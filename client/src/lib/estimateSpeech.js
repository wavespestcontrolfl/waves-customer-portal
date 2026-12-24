// Turns what somebody said or typed ("pest control and lawn care, nine a year, add the senior
// discount") into changes to the estimate. Plain word matching against the service list and the
// discount list: no AI call, so it is instant, free and gives the same answer every time.
//
// Nothing is dropped without a word: what does not match comes back in `issues` for the screen to ask about.
import { ESTIMATE_SERVICES, serviceAt, serviceByKey } from './estimateServiceCatalog';

const NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const CADENCES = [
  ['every other month', 6], ['every two month', 6], ['bi monthly', 6], ['bimonthly', 6],
  ['every six week', 9], ['every 6 week', 9], ['seasonal', 9],
  ['every three month', 4], ['every 3 month', 4], ['every quarter', 4], ['quarterly', 4],
  ['every month', 12], ['once a month', 12], ['monthly', 12],
  ['one time', 'once'], ['just once', 'once'], ['once', 'once'],
];
// "No" always means off. "Remove" means off only for something already on the estimate: "remove the wasp nest" is a job.
const NOT = ['no', 'not', 'without', 'never', 'dont', 'doesnt', 'didnt', 'wont', 'cant', 'isnt'];
const OFF = ['take off', 'take out', 'leave off', 'leave out', 'skip', 'drop', 'cancel'];
const MAYBE_OFF = ['remove', 'delete', 'get rid of'];
const ON = ['add', 'want', 'need', 'plus', 'include'];
const FILLER = new Set(('a an the and or of for to in on at by with is it its are be am was as so i we you he she they them him her his their our my me us '
  + 'this that these those there here please ok okay um uh yeah yes hey well just also too then now maybe like would will can could should let lets do does did done '
  + 'have has had got get give put make start set up go going gonna want need add plus include some any both all more another thing stuff '
  + 'customer client house home property inside outside interior exterior around service treatment control care plan program regular recurring annual yearly '
  + 'estimate quote price time visit application year per each every month week ma am sir folk people lady guy who which about okay also same off out').split(' '));

function stem(word) {
  if (word.length < 4 || word.endsWith('ss')) return word;
  if (/(ch|sh|o|x)es$/.test(word)) return word.slice(0, -2);
  return word.endsWith('s') ? word.slice(0, -1) : word;
}

const words = (text) => String(text || '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/\.(?!\d)|[^a-z0-9%.]+/g, ' ').trim().split(' ').filter(Boolean);
const stems = (text) => words(text).map(stem);

// Words, with a null where the speaker paused (comma, full stop, new line).
// A comma inside a number is not a pause.
const tokensOf = (text) => String(text || '').replace(/(\d),(?=\d{3}\b)/g, '$1').split(/[,;\n!?]+|\.(?!\d)/).flatMap((part) => [...words(part).map((raw) => ({ raw, stem: stem(raw) })), null]);

const phrase = (text, hit) => ({ stems: stems(text), hit });

const SERVICE_PHRASES = ESTIMATE_SERVICES.flatMap((service) => [service.label, ...service.say].map((text) => phrase(text, { type: 'service', key: service.key })));
const FIXED_PHRASES = [
  ...CADENCES.map(([text, count]) => phrase(text, { type: 'cadence', count })),
  ...NOT.map((text) => phrase(text, { type: 'not' })),
  ...OFF.map((text) => phrase(text, { type: 'off' })),
  ...MAYBE_OFF.map((text) => phrase(text, { type: 'maybeOff' })),
  ...ON.map((text) => phrase(text, { type: 'on' })),
  ...['commercial', 'residential'].flatMap((kind) => ['', ' property', ' building'].map((rest) => phrase(kind + rest, { type: 'property', commercial: kind === 'commercial' }))),
];

function discountPhrases(discounts) {
  return discounts.flatMap((row) => {
    const short = row.name.replace(/\bdiscount\b/ig, ' ').trim();
    return [row.name, short, `${short} discount`].filter((text) => words(text).length).map((text) => phrase(text, { type: 'discount', key: row.discount_key }));
  });
}

const matchesAt = (tokens, at, item) => item.stems.every((word, i) => tokens[at + i]?.stem === word);

const numberOf = (token) => (token ? NUMBERS[token.raw] ?? (/^\d{1,5}$/.test(token.raw) ? Number(token.raw) : null) : null);

// "nine", "9 a year", "nine times per year"
function readNumber(tokens, at) {
  const count = numberOf(tokens[at]);
  if (count === null) return null;
  let end = at + 1;
  while (['time', 'visit', 'application', 'treatment', 'a', 'per', 'each', 'every', 'year', 'yr'].includes(tokens[end]?.stem)) end += 1;
  const yearly = tokens.slice(at + 1, end).some((token) => ['year', 'yr', 'time', 'visit', 'application'].includes(token.stem));
  return { type: yearly ? 'cadence' : 'number', count, length: yearly ? end - at : 1 };
}

function readTokens(tokens, phrases) {
  const items = [];
  for (let at = 0; at < tokens.length;) {
    if (!tokens[at]) { items.push({ type: 'pause' }); at += 1; continue; }
    const best = phrases.filter((item) => matchesAt(tokens, at, item)).sort((a, b) => b.stems.length - a.stems.length)[0];
    const number = readNumber(tokens, at);
    if (best && !(number && number.length > best.stems.length)) {
      items.push({ ...best.hit, heard: tokens.slice(at, at + best.stems.length).map((token) => token.raw).join(' ') });
      at += best.stems.length;
    } else if (number) {
      items.push(number);
      at += number.length;
    } else {
      items.push({ type: 'word', ...tokens[at] });
      at += 1;
    }
  }
  return items;
}

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

// A near miss ("mosqito", "tree and scrub"): close enough to ask about, never close enough to add on its own.
function nearest(heard, phrases) {
  const text = stems(heard).join(' ');
  if (text.length < 4) return null;
  const allowed = text.length < 7 ? 1 : 2;
  let best = null;
  for (const item of phrases) {
    const target = item.stems.join(' ');
    if (Math.abs(target.length - text.length) > allowed) continue;
    const off = distance(text, target);
    if (off <= allowed && (!best || off < best.off)) best = { off, hit: item.hit };
  }
  return best?.hit || null;
}

const isFiller = (item) => FILLER.has(item.raw) || FILLER.has(item.stem);

// Words nobody matched, in runs, with the filler at both ends cut off.
function leftoverRuns(items) {
  const runs = [];
  let run = [];
  const close = () => {
    while (run.length && isFiller(run[0])) run.shift();
    while (run.length && isFiller(run[run.length - 1])) run.pop();
    if (run.length) runs.push(run.map((item) => item.raw).join(' '));
    run = [];
  };
  for (const item of items) {
    if (item.type !== 'word' || item.raw === 'and') close();
    else run.push(item);
  }
  close();
  return runs;
}

// Which service "nine a year" belongs to: the one named right after it ("quarterly pest control"), else the last one named.
function ownerOf(items, at) {
  for (let i = at + 1; i < items.length && items[i].type !== 'pause'; i += 1) {
    if (items[i].type === 'service') return items[i].key;
    if (items[i].type !== 'word' || !isFiller(items[i]) || items[i].raw === 'and') break;
  }
  for (let i = at - 1; i >= 0; i -= 1) if (items[i].type === 'service') return items[i].key;
  return null;
}

function applyCount(result, key, item) {
  const entry = result.add.get(key);
  if (!entry) return;
  const service = serviceAt(serviceByKey(key), result.commercial);
  if (item.count === 'once') {
    if (service.plan) result.issues.push({ type: 'count', key, count: 'once' });
    if (!service.once) return;
    result.add.delete(key);
    result.add.set(service.once, {});
    return;
  }
  const amount = service.ask?.find((question) => question.number);
  if (item.type === 'number' && amount) { entry[amount.field] = String(item.count); return; }
  const option = service.change?.options.find((o) => o.count === item.count);
  if (option) entry[service.change.field] = option.value;
  else result.issues.push({ type: 'count', key, count: item.count });
}

// A bare number says how many only when no other word claims it: "one house", "20 percent", "2,000 sq ft".
function isCount(items, at) {
  const item = items[at];
  if (item.type !== 'number') return item.type === 'cadence';
  const next = items[at + 1];
  return item.count > 1 && !(next?.type === 'word' && !isFiller(next));
}

function applyCounts(result, items) {
  items.forEach((item, at) => {
    const key = ownerOf(items, at);
    if (key && (isCount(items, at) || hasAmount(key, item))) applyCount(result, key, item);
    else if (!key && item.type === 'cadence') result.issues.push({ type: 'unknown', heard: item.heard || `${item.count} a year` });
  });
}

const hasAmount = (key, item) => item.type === 'number' && serviceByKey(key).ask?.some((question) => question.number);

// Is there a "not" before this, with nothing named and no pause in between? "Do not really need ...".
function isNegated(items, at) {
  let i = at - 1;
  while (items[i]?.type === 'word') i -= 1;
  return items[i]?.type === 'not';
}

// What the words so far mean for the next thing named: 'on', 'off', 'maybeOff', or 'keep' ("do not remove").
function modeAfter(mode, items, at) {
  const { type } = items[at];
  if (type === 'not') return 'off';
  if (type === 'on') return isNegated(items, at) ? 'off' : 'on';
  if (type === 'off' || type === 'maybeOff') return isNegated(items, at) ? 'keep' : type;
  // A "not" about the property says nothing about the services after it, and a "not" ends where the speaker pauses.
  if (type === 'property' && items[at + 1]?.type !== 'service') return 'on';
  if (type === 'pause' && items.slice(items.findLastIndex((item, i) => i < at && item.type === 'pause') + 1, at).some((item) => item.type === 'not')) return 'on';
  return mode;
}

// "Commercial", "not commercial", "residential". The last one said counts; "no commercial pest control" is about the service.
function readProperty(items, commercial) {
  return items.reduce((now, item, at) => {
    if (item.type !== 'property') return now;
    if (!isNegated(items, at)) return item.commercial;
    return items[at + 1]?.type === 'service' ? now : !item.commercial;
  }, commercial);
}

function applyService(result, item, mode, onEstimate, mayAdd) {
  const present = onEstimate.includes(item.key) || result.add.has(item.key);
  if (mode === 'keep') return;
  if (mode === 'off' || (mode === 'maybeOff' && present)) {
    result.remove.add(item.key);
    result.add.delete(item.key);
  } else if (mayAdd.has(item.key)) {
    result.add.set(item.key, result.add.get(item.key) || {});
    result.remove.delete(item.key);
  } else result.issues.push({ type: 'unknown', heard: item.heard });
}

// Every service and discount that was named: on, or off when the words before it say so.
function applyNames(result, items, onEstimate, mayAdd) {
  let mode = 'on';
  items.forEach((item, at) => {
    mode = modeAfter(mode, items, at);
    if (item.type === 'discount' && mode !== 'keep') result.discount = mode === 'on' ? item.key : null;
    if (item.type === 'service') applyService(result, item, mode, onEstimate, mayAdd);
  });
}

// What to ask about words nothing matched.
function leftoverIssue(heard, mayAdd) {
  if (/\bdiscount\b|\bpercent\b|%/.test(heard)) return { type: 'discount', heard };
  const hit = nearest(heard, SERVICE_PHRASES);
  return hit && mayAdd.has(hit.key) ? { type: 'maybe', key: hit.key, heard } : { type: 'unknown', heard };
}

/**
 * @param text       what was said or typed
 * @param onEstimate keys already on the estimate
 * @param offered    keys that may be added now
 * @param discounts  rows of the Discounts list this person may give
 * @param commercial this is a commercial property
 * @returns {{commercial: boolean, add: {key, set}[], remove: string[], discount: string|null|undefined, issues: object[]}}
 *          discount: a key to set, null to take it off, undefined for no change
 */
export function readEstimateSpeech(text, { onEstimate = [], offered = ESTIMATE_SERVICES.map((s) => s.key), discounts = [], commercial = false } = {}) {
  const mayAdd = new Set(offered);
  const items = readTokens(tokensOf(text), [...SERVICE_PHRASES, ...discountPhrases(discounts), ...FIXED_PHRASES]);
  const result = { commercial: readProperty(items, commercial), add: new Map(), remove: new Set(), discount: undefined, issues: [] };
  applyNames(result, items, onEstimate, mayAdd);
  applyCounts(result, items);
  const questions = leftoverRuns(items).map((heard) => leftoverIssue(heard, mayAdd)).filter((issue) => !(issue.type === 'maybe' && result.add.has(issue.key)));
  return { commercial: result.commercial, add: [...result.add].map(([key, set]) => ({ key, set })), remove: [...result.remove], discount: result.discount, issues: [...result.issues, ...questions] };
}

// The list under the box: everything when it is empty, else what the typed letters match in a name or one of its other words.
export function searchServices(text, services) {
  const typed = words(text).join(' ');
  if (!typed) return services;
  const hits = (value) => ` ${words(value).join(' ')}`.includes(` ${typed}`);
  return services
    .map((service) => ({ service, rank: hits(service.label) ? 0 : (service.say || []).some(hits) ? 1 : 2 }))
    .filter((row) => row.rank < 2)
    .sort((a, b) => a.rank - b.rank)
    .map((row) => row.service);
}
