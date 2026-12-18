/**
 * Person-name matching shared across the portal — the ONE place for
 * "is this the same person?" name logic (rule 15). Extracted 2026-09-02 from
 * call-recording-processor.js (where it matched call-extracted names against
 * customer records) so the Zelle payment-notice reconciler corroborates a
 * bank-notice payer name against an invoice's customer with the same policy.
 *
 * Policy: names are compared on normalized parts (lowercase, alphanumerics
 * only). First names are compatible when equal or in the same NANP nickname
 * group ("Bob" ↔ "Robert"). Last names must be exactly equal where both are
 * known — typo variants are a conflict on purpose (a near-miss is a lead for
 * a human, never a match).
 */
// Byte-identical twin of the SQL normalization in call-recording-processor
// (LOWER(REGEXP_REPLACE(name, '[^a-zA-Z0-9]', '', 'g'))) — the two must
// agree, so this deliberately does NOT fold diacritics.
function normalizeNamePart(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Diacritic-folding variant for comparisons that never touch SQL (the Zelle
// payer corroboration): NFD splits "é" into "e" + a combining mark, so
// "José Nuñez" and "Jose Nunez" normalize identically instead of the
// accented letters vanishing ("jos nuez").
// Latin letters NFD does not decompose — folded by table so "Søren" is
// "soren", not "sren".
const NON_DECOMPOSING = { 'ø': 'o', 'Ø': 'O', 'ł': 'l', 'Ł': 'L', 'œ': 'oe', 'Œ': 'OE', 'æ': 'ae', 'Æ': 'AE', 'ß': 'ss', 'đ': 'd', 'Đ': 'D', 'ð': 'd', 'Ð': 'D', 'þ': 'th', 'Þ': 'TH', 'ı': 'i' };
// Folds accents and the table above but keeps case, spaces and punctuation,
// so a caller that needs word boundaries (fuzzy retrieval) tokenizes on the
// same folding policy instead of keeping its own.
function foldNameLetters(value) {
  return String(value || '')
    .replace(/[øØłŁœŒæÆßđĐðÐþÞı]/g, (c) => NON_DECOMPOSING[c] || c)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}
function normalizeNameFolded(value) {
  return normalizeNamePart(foldNameLetters(value));
}

// Common NANP nickname/diminutive groups — "Bob" calling from a line whose
// record says "Robert" is the same person for phone-scoped matching (the
// phone already narrows candidates to one household/office; last-name
// agreement is still enforced where both are known).
const NICKNAME_GROUPS = [
  ['robert', 'rob', 'bob', 'bobby', 'robbie'],
  ['william', 'will', 'bill', 'billy', 'willie', 'liam'],
  ['michael', 'mike', 'mikey', 'mick'],
  ['james', 'jim', 'jimmy', 'jamie'],
  ['thomas', 'tom', 'tommy'],
  ['david', 'dave', 'davey'],
  ['daniel', 'dan', 'danny'],
  ['christopher', 'chris', 'topher'],
  ['christine', 'christina', 'chris', 'chrissy', 'tina'],
  ['katherine', 'catherine', 'kate', 'kathy', 'cathy', 'katie', 'kat', 'kitty'],
  ['elizabeth', 'liz', 'beth', 'lizzie', 'eliza', 'betsy'],
  ['margaret', 'peggy', 'meg', 'maggie', 'marge'],
  ['john', 'jack', 'johnny', 'jon'],
  ['jonathan', 'jon', 'johnny'],
  ['richard', 'rick', 'rich', 'dick', 'ricky'],
  ['anthony', 'tony'],
  ['steven', 'stephen', 'steve'],
  ['joseph', 'joe', 'joey'],
  ['samuel', 'sam', 'sammy'],
  ['samantha', 'sam', 'sammy'],
  ['alexander', 'alex', 'al'],
  ['alexandra', 'alex', 'lexi', 'sandra'],
  ['matthew', 'matt'],
  ['andrew', 'andy', 'drew'],
  ['gregory', 'greg'],
  ['jeffrey', 'jeff'],
  ['edward', 'ed', 'eddie', 'ted', 'ned'],
  ['ronald', 'ron', 'ronnie'],
  ['donald', 'don', 'donnie'],
  ['kenneth', 'ken', 'kenny'],
  ['lawrence', 'larry'],
  ['gerald', 'jerry'],
  ['terrence', 'terry'],
  ['patrick', 'pat', 'paddy'],
  ['patricia', 'pat', 'patty', 'trish', 'tricia'],
  ['susan', 'sue', 'susie', 'suzy'],
  ['deborah', 'debra', 'deb', 'debbie'],
  ['barbara', 'barb', 'babs'],
  ['jennifer', 'jen', 'jenny'],
  ['jessica', 'jess', 'jessie'],
  ['victoria', 'vicky', 'tori'],
  ['nicholas', 'nick', 'nicky'],
  ['timothy', 'tim', 'timmy'],
  ['benjamin', 'ben', 'benny'],
  ['charles', 'charlie', 'chuck', 'chas'],
  ['frederick', 'fred', 'freddie'],
  ['raymond', 'ray'],
  ['walter', 'walt', 'wally'],
  ['harold', 'hal', 'harry'],
  ['henry', 'hank', 'harry'],
  ['francis', 'frank', 'frankie'],
  ['frances', 'fran', 'frannie'],
  ['dorothy', 'dot', 'dottie'],
  ['florence', 'flo'],
  ['virginia', 'ginny', 'ginger'],
  ['pamela', 'pam'],
  ['cynthia', 'cindy'],
  ['sandra', 'sandy'],
  ['linda', 'lindy'],
  ['rebecca', 'becky', 'becca'],
  ['kimberly', 'kim'],
  ['michelle', 'shelly'],
  ['stephanie', 'steph'],
  ['melissa', 'mel', 'missy'],
  ['amanda', 'mandy'],
  ['abigail', 'abby'],
  ['gabriel', 'gabe'],
  ['gabriella', 'gabby'],
  ['isabella', 'izzy', 'bella'],
  ['zachary', 'zach', 'zack'],
  ['joshua', 'josh'],
  ['nathaniel', 'nathan', 'nate', 'nat'],
  ['leonard', 'leo', 'lenny'],
  ['theodore', 'ted', 'theo', 'teddy'],
  ['albert', 'al', 'bert'],
  ['arthur', 'art', 'artie'],
  ['eugene', 'gene'],
  ['vincent', 'vince', 'vinny'],
  ['peter', 'pete'],
  ['philip', 'phil'],
  ['douglas', 'doug'],
  ['russell', 'russ', 'rusty'],
  ['martin', 'marty'],
  ['stanley', 'stan'],
  ['norman', 'norm'],
  ['dennis', 'denny'],
  ['glenn', 'glen'],
  ['carolyn', 'caroline', 'carol', 'carrie'],
  ['eleanor', 'ellie', 'nora'],
  ['emily', 'em', 'emmy'],
  ['natalie', 'nat'],
  ['angela', 'angie'],
  ['brenda', 'bren'],
  ['sharon', 'shari'],
  ['diane', 'diana', 'di'],
  ['janet', 'jan'],
  ['janice', 'jan'],
  ['judith', 'judy'],
  ['carol', 'carole'],
  ['ann', 'anne', 'annie', 'anna'],
  ['mary', 'marie', 'maria', 'molly', 'polly'],
  ['martha', 'marty', 'mattie'],
  ['helen', 'nell', 'nellie'],
  ['ruth', 'ruthie'],
  ['gerald', 'gerry'],
  ['gordon', 'gordy'],
  ['leslie', 'les'],
  ['wesley', 'wes'],
  ['curtis', 'curt'],
  ['calvin', 'cal'],
  ['bernard', 'bernie'],
  ['clifford', 'cliff'],
  ['duane', 'dwayne'],
  ['randall', 'randy'],
  ['rodney', 'rod'],
  ['roger', 'rodge'],
  ['bradley', 'brad'],
  ['brandon', 'bran'],
  ['jacob', 'jake'],
  ['lucas', 'luke'],
  ['maxwell', 'max'],
  ['oliver', 'ollie'],
  ['sebastian', 'seb'],
  ['veronica', 'ronnie'],
  ['gwendolyn', 'gwen'],
  ['jacqueline', 'jackie'],
  ['josephine', 'jo', 'josie'],
  ['kathleen', 'kathy', 'kate'],
  ['lillian', 'lily'],
  ['madeline', 'maddie'],
  ['penelope', 'penny'],
  ['priscilla', 'cilla'],
  ['rosemary', 'rose', 'rosie'],
  ['suzanne', 'sue', 'suzy'],
  ['valerie', 'val'],
  ['yvonne', 'vonnie'],
];
const NICKNAME_LOOKUP = new Map();
for (const group of NICKNAME_GROUPS) {
  for (const name of group) {
    const set = NICKNAME_LOOKUP.get(name) || new Set();
    for (const variant of group) set.add(variant);
    NICKNAME_LOOKUP.set(name, set);
  }
}
function firstNameVariants(normalizedFirst) {
  const variants = NICKNAME_LOOKUP.get(normalizedFirst);
  return variants ? [...variants] : [normalizedFirst];
}
// How many nickname groups a token belongs to. "pat" (Patrick / Patricia),
// "chris", "sam", "alex" span two — that merge is fine for the call processor
// (a phone already narrows the household) but NOT for money: a bank name must
// map to ONE canonical given name or match the customer exactly.
const NICKNAME_GROUP_COUNT = new Map();
for (const group of NICKNAME_GROUPS) {
  for (const name of group) NICKNAME_GROUP_COUNT.set(name, (NICKNAME_GROUP_COUNT.get(name) || 0) + 1);
}
function payerFirstNameCompatible(payerRun, customerFirst) {
  if (!payerRun || !customerFirst) return false;
  if (payerRun === customerFirst) return true;
  if ((NICKNAME_GROUP_COUNT.get(payerRun) || 0) !== 1) return false;
  return sameFirstName(payerRun, customerFirst);
}
// Same person's first name with no guess: equal, or nickname variants where
// NEITHER name sits in more than one nickname group. "bill"/"william" pass;
// "pat" (patrick and patricia) matches only "pat". For evidence about someone
// who may be a different household member (a parcel's co-owner).
function sameFirstNameUnambiguous(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if ((NICKNAME_GROUP_COUNT.get(a) || 0) !== 1 || (NICKNAME_GROUP_COUNT.get(b) || 0) !== 1) return false;
  return sameFirstName(a, b);
}
function sameFirstName(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const variants = NICKNAME_LOOKUP.get(a);
  return !!variants && variants.has(b);
}

// Bank-notice payer name ("RAAKESH DUSHYANTHAN", "Pat & Sam Doe", "Doe, Robert",
// "MARIA DE LA CRUZ", "ALICE JONES & ROBERT DOE") vs an invoice's customer.
// The line is split into PERSONS first (on "&" / "and"), and both name parts
// must belong to the SAME person: the customer's last name must be that
// person's surname — the trailing token run, or everything before the comma
// in "Last, First" form — and the LEADING run of the remaining tokens must be
// first-name-compatible — equal, or a nickname that belongs to exactly ONE
// group ("Bob" → Robert; never "Pat", "Chris", "Sam", "Alex", which span two
// names); compound "Mary Ann" joins; a middle name never counts. Generational suffixes (Jr, Sr, II…) are ignored. A single-token person shares the surname of the last person on
// the line ("Pat & Robert Doe"). Initials never satisfy the first-name leg;
// a missing customer name part never corroborates (amount alone is not
// identity).
// Surname particles: a run that starts right after one of these is a fragment
// of a compound surname, never the whole surname.
const SURNAME_PARTICLES = new Set(['de', 'del', 'della', 'di', 'da', 'do', 'dos', 'das', 'la', 'le', 'van', 'von', 'der', 'den', 'du', 'st', 'san', 'santa', 'mac', 'mc', 'al', 'el', 'bin', 'ibn']);
// Generational suffixes are never part of a surname on the customer record.
const NAME_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv']);
function tokensOf(text) {
  return String(text || '').split(/\s+/).map(normalizeNameFolded).filter((t) => t.length > 1 && !NAME_SUFFIXES.has(t));
}
// The given name is the LEADING run of a person's given tokens ("Mary Ann"
// joins; "Robert James" is Robert with a middle name, never James) — so a
// middle name can never satisfy the first-name leg.
function givenNameRuns(tokens) {
  const runs = [];
  for (let j = 1; j <= tokens.length; j += 1) runs.push(tokens.slice(0, j).join(''));
  return runs;
}
// [{ given: [tokens], surname: [tokens] }] per person on the line.
function personsOf(payerName) {
  // Joint-line separators: "&", "and", "or", "/", "+", ";" (case-insensitive).
  const people = String(payerName || '').split(/\s*[&/+;]\s*|\s+(?:and|or)\s+/i).map((p) => p.trim()).filter(Boolean);
  const parsed = people.map((person) => {
    const comma = person.indexOf(',');
    if (comma > -1) {
      const given = tokensOf(person.slice(comma + 1));
      // "Doe, Robert" is Last, First; "Robert Doe, Sr." is a suffix comma —
      // nothing but suffixes after it means the line is First Last.
      if (given.length) return { surname: tokensOf(person.slice(0, comma)), given, fixedSurname: true };
    }
    return { all: tokensOf(person) };
  });
  // Shared surname ONLY for single-token people ("PAT & ROBERT DOE"). A
  // multi-token earlier person ("MARY ANN & ROBERT SMITH", "ALICE JONES &
  // ROBERT DOE") is ambiguous — "Ann" and "Jones" are indistinguishable
  // without a dictionary — so it is read as written and, when that reading
  // corroborates nobody, the notice parks for a human. Borrowing the final
  // surname there would let "Alice Jones" settle Alice Doe's invoice.
  // Only a TWO-token final name ("ROBERT DOE") lends its surname; with a
  // middle name ("ROBERT JAMES DOE") the surname is ambiguous — nothing is
  // borrowed and a single-token person parks for a human.
  const last = parsed[parsed.length - 1];
  const borrowed = last && !last.fixedSurname && last.all && last.all.length === 2 ? last.all.slice(1) : null;
  return parsed.map((p) => (p.all && p.all.length === 1 && borrowed ? { all: [...p.all, ...borrowed] } : p));
}
function personCorroborates(person, customerFirst, customerLast) {
  if (person.fixedSurname) {
    return person.surname.join('') === customerLast && givenNameRuns(person.given).some((r) => payerFirstNameCompatible(r, customerFirst));
  }
  const tokens = person.all || [];
  // The surname is a trailing run; the given name lives in what precedes it.
  // A run whose preceding token is a surname particle ("de la Cruz", "van
  // Dyke") is not a surname by itself — "Cruz" must not corroborate a Maria
  // Cruz when the bank says Maria De La Cruz.
  for (let k = tokens.length - 1; k >= 1; k -= 1) {
    if (tokens.slice(k).join('') === customerLast) {
      if (SURNAME_PARTICLES.has(tokens[k - 1])) continue;
      if (givenNameRuns(tokens.slice(0, k)).some((r) => payerFirstNameCompatible(r, customerFirst))) return true;
    }
  }
  return false;
}
function personSurnameMatches(person, customerLast) {
  if (person.fixedSurname) {
    return person.given.length > 0 && person.surname.join('') === customerLast;
  }
  const tokens = person.all || [];
  for (let k = tokens.length - 1; k >= 1; k -= 1) {
    if (tokens.slice(k).join('') === customerLast) {
      if (SURNAME_PARTICLES.has(tokens[k - 1])) continue;
      return true;
    }
  }
  return false;
}
function payerNameCorroborates(payerName, customer = {}) {
  const customerLast = normalizeNameFolded(customer.last_name);
  const customerFirst = normalizeNameFolded(customer.first_name);
  if (!customerLast || !customerFirst) return false;
  return personsOf(payerName).some((person) => personCorroborates(person, customerFirst, customerLast));
}
// Whole-surname match for ranking/reviewing household Zelle payments (e.g. spouse
// or sibling paying under the same surname). Requires a surname >= 3 normalized
// chars and at least one given-name token beside it; respects surname particles.
function payerLastNameMatches(payerName, customer = {}) {
  const customerLast = normalizeNameFolded(customer.last_name);
  if (!customerLast || customerLast.length < 3) return false;
  return personsOf(payerName).some((person) => personSurnameMatches(person, customerLast));
}
const BUSINESS_DESIGNATORS = new Set([
  'llc', 'inc', 'corp', 'corporation', 'co', 'company', 'ltd', 'limited',
  'lp', 'llp', 'pllc', 'pc', 'pa', 'trust', 'estate', 'holdings', 'properties',
  'property', 'services', 'service', 'group', 'management', 'mgmt', 'hoa',
  'association', 'assoc', 'bank', 'church', 'foundation', 'partners', 'dba',
  'enterprises', 'solutions', 'ventures', 'capital', 'realty', 'investments',
  'pest', 'control', 'lawn', 'landscape', 'landscaping',
]);
function rawNameTokens(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean)
    .map((raw) => ({ raw, norm: normalizeNameFolded(raw) }))
    .filter((t) => t.norm.length > 0);
}
function popSuffixes(tokens) {
  while (tokens.length && NAME_SUFFIXES.has(tokens[tokens.length - 1].norm)) tokens.pop();
  return tokens;
}
function isCredibleSimpleGiven(given) {
  if (!given.length || given.length > 2) return false;
  if (given[0].norm.length < 2 || BUSINESS_DESIGNATORS.has(given[0].norm)) return false;
  return given.length === 1 || given[1].norm.length === 1;
}
function simpleCommaSurnameMatches(rawPayer, comma, customerLast) {
  if (rawPayer.indexOf(',', comma + 1) > -1) return false;
  const before = rawNameTokens(rawPayer.slice(0, comma));
  const after = popSuffixes(rawNameTokens(rawPayer.slice(comma + 1)));
  if (!after.length) return null; // suffix-only comma ("Pat Vance, Jr.") -> parse before-comma as First Last
  return before.length === 1 && !before[0].raw.includes('-') && before[0].norm === customerLast && isCredibleSimpleGiven(after);
}
function simpleTrailingSurnameMatches(text, customerLast) {
  const tokens = popSuffixes(rawNameTokens(text));
  if (tokens.length < 2) return false;
  const surname = tokens[tokens.length - 1];
  if (surname.raw.includes('-') || surname.norm !== customerLast) return false;
  if (SURNAME_PARTICLES.has(tokens[tokens.length - 2].norm)) return false;
  return isCredibleSimpleGiven(tokens.slice(0, -1));
}
// Strict single-word surname guard for dark-gated last-name auto-apply:
// validates raw token positions (never dropping trailing initials), rejects
// business designators, compound/hyphenated surnames, multi-word payer names,
// joint bank lines ("A & B"), single-word lines, and particle fragments.
function isSimpleWholeSurname(payerName, customerLastName) {
  const rawLast = String(customerLastName || '').trim();
  const customerLast = normalizeNameFolded(rawLast);
  if (!rawLast || /[\s-]/.test(rawLast) || customerLast.length < 3 || BUSINESS_DESIGNATORS.has(customerLast)) return false;
  const rawPayer = String(payerName || '').trim();
  if (!rawPayer || /\s*[&/+;]\s*|\s+(?:and|or)\s+/i.test(rawPayer)) return false;
  const comma = rawPayer.indexOf(',');
  if (comma > -1) {
    const commaMatch = simpleCommaSurnameMatches(rawPayer, comma, customerLast);
    if (commaMatch !== null) return commaMatch;
    return simpleTrailingSurnameMatches(rawPayer.slice(0, comma), customerLast);
  }
  return simpleTrailingSurnameMatches(rawPayer, customerLast);
}
function personIdentityKeys(person) {
  if (person.fixedSurname) {
    const first = person.given[0];
    const last = person.surname.join('');
    return first && last ? [`${first}|${last}`] : [];
  }
  const tokens = person.all || [];
  if (tokens.length < 2) return [];
  const first = tokens[0];
  const keys = new Set();
  for (let k = tokens.length - 1; k >= 1; k -= 1) {
    if (SURNAME_PARTICLES.has(tokens[k - 1])) continue;
    keys.add(`${first}|${tokens.slice(k).join('')}`);
  }
  return [...keys];
}
// Format-invariant payer identity check (matches "Pat Vance", "Vance, Pat",
// "Pat A Vance", "VANCE, PAT JR", accented variants, and joint lines).
function samePayerIdentity(payerA, payerB) {
  const foldedA = normalizeNameFolded(payerA);
  const foldedB = normalizeNameFolded(payerB);
  if (!foldedA || !foldedB) return false;
  if (foldedA === foldedB) return true;
  const keysA = new Set(personsOf(payerA).flatMap(personIdentityKeys));
  if (!keysA.size) return false;
  return personsOf(payerB).some((p) => personIdentityKeys(p).some((k) => keysA.has(k)));
}

// Finite transcription spellings for phone-scoped call identity, and for
// the record's spelling in staff dictation (utils/name-spelling.js). Do not
// infer identity from edit distance: Aisha and Alisha can share one phone.
// Payer identity retains its existing, stricter nickname policy.
const SPOKEN_FIRST_NAME_SPELLINGS = [
  ['jason', 'jayson'], ['jennifer', 'jenifer'],
  ['debbie', 'debbi'], ['hannah', 'hanna'],
  // 2026-10-07: a voicemail and a callback minted two leads when the two
  // transcripts spelled one first name with c and with k.
  ['carl', 'karl'], ['eric', 'erik'], ['marc', 'mark'], ['nick', 'nik'],
  ['sara', 'sarah'], ['philip', 'phillip'],
  // 2026-11-06: staff texts greeted customers by the other spelling.
  ['alison', 'allison', 'allyson', 'alyson'], ['gena', 'gina'], ['madison', 'madyson', 'maddison'],
];
const SPOKEN_FIRST_NAME_GROUPS = SPOKEN_FIRST_NAME_SPELLINGS.map(group => new Set(group.flatMap(firstNameVariants)));
function spokenFirstNameVariants(name) {
  if (!name) return [];
  const variants = new Set(firstNameVariants(name));
  for (const group of SPOKEN_FIRST_NAME_GROUPS) {
    if (group.has(name)) for (const variant of group) variants.add(variant);
  }
  return [...variants];
}
function sameSpokenFirstName(a, b) {
  return !!b && spokenFirstNameVariants(a).includes(b);
}
/** The other listed spellings of one spoken first name, nicknames left out: 'sarah' -> ['sara']. */
function spokenFirstNameSpellings(name) {
  const group = SPOKEN_FIRST_NAME_SPELLINGS.find((spellings) => spellings.includes(name));
  return group ? group.filter((spelling) => spelling !== name) : [];
}

module.exports = {
  normalizeNamePart,
  normalizeNameFolded,
  foldNameLetters,
  firstNameVariants,
  sameFirstName,
  sameFirstNameUnambiguous,
  sameSpokenFirstName,
  spokenFirstNameVariants,
  spokenFirstNameSpellings,
  payerNameCorroborates,
  payerLastNameMatches,
  isSimpleWholeSurname,
  samePayerIdentity,
};
