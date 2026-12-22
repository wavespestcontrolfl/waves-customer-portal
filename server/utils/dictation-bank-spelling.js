'use strict';

/**
 * Offline PR C2 spelling, spacing, and pest-name casing pass driven by the Waves
 * dictation word bank ($0, deterministic, modeled on respellRecordName).
 *
 * Rules (owner 2026-12-20 / 2026-12-21):
 *  - Spelling, spacing, hyphenation, and case only; never swap one real English word for another.
 *  - Plain-word product names (Image, Secure, Merit, Eagle, Talon, Pivot...) are never respelled.
 *  - Skip whenever two distinct bank terms match (unique-match only).
 *  - German cockroach / German roach: small `g` mid-sentence, capital `G` only at sentence start
 *    or inside a live service name (e.g. "German Roach Cleanout Service").
 *  - Other place-name pests (American, Formosan, Argentine, Florida, Asian, Oriental...) keep
 *    their capital on the place word while fixing Title-Cased pest nouns mid-sentence.
 */
const { isCommonEnglishWord } = require('../config/common-english-words');

// Plain-word products and homophones that the compact bundled lexicon omits: NEVER single-word swapped.
const PLAIN_ENGLISH_GUARD_WORDS = new Set([
  'image', 'secure', 'merit', 'distance', 'revolution', 'heritage', 'eagle', 'safari', 'talon', 'pivot',
  'demand', 'suspend', 'tempo', 'advance', 'alpine', 'phantom', 'summit', 'impact', 'triumph', 'celsius',
  'speed', 'control', 'shield', 'guard', 'banner', 'beacon', 'compass', 'mentor', 'pioneer', 'spectre',
  'vanguard', 'venom', 'parish', 'midget', 'midgets', 'grass', 'hammer', 'dollar', 'weed', 'dove', 'flora',
  'ranch', 'throne', 'sulfur', 'roach', 'cockroach', 'roaches', 'cockroaches', 'swarm', 'swarms', 'chin',
  'chins', 'essay', 'essays', 'tree', 'trees', 'nut', 'nuts', 'edge', 'care', 'wood', 'dry', 'site', 'one',
  'wave', 'flow', 'zone', 'lake', 'service', 'treatment', 'post', 'pre', 're', 'ad', 'co', 'les', 'f',
  'certainty', 'wisdom', 'arena', 'basis', 'cargo', 'crest', 'crown', 'drive', 'fame', 'fleet', 'force',
  'fusion', 'glory', 'grace', 'honor', 'horizon', 'karma', 'legend', 'liberty', 'manor', 'matrix', 'noble',
  'oasis', 'oracle', 'patriot', 'prism', 'pulse', 'quest', 'rally', 'realm', 'reign', 'relic', 'ridge',
  'rival', 'scout', 'select', 'sentry', 'signal', 'solstice', 'spark', 'spirit', 'surge', 'target',
  'titan', 'tonic', 'torch', 'tower', 'trace', 'trail', 'trident', 'trinity', 'valor', 'vector', 'verdict',
  'vertex', 'vigor', 'vista', 'vortex', 'zenith', 'gel', 'bait', 'foam', 'dust', 'spray', 'mesh', 'traps',
]);

const SITE_ONE_BLOCK_AFTER_RE = /^\s+(?:hour|hours|day|days|more|time|times|visit|visits|minute|minutes|week|weeks|of)\b/i;
const SITE_ONE_BLOCK_BEFORE_RE = /\bon\s+$/i;
const DRY_WOOD_TERMITE_AFTER_RE = /^\s+termites?\b/i;
const DEFAULT_SERVICE_PHRASE_RE = /\b(?:Vehicle\s+)?German\s+(?:Roach|Cockroach)\s+(?:Cleanout|Treatment|Service|Control|Program|Inspection)(?:\s+Service)?\b/gi;
const GERMAN_PEST_RE = /\b(German)\s+(cockroach(?:es)?|roach(?:es)?)\b/gi;
const PLACE_PEST_RE = /\b(American|Formosan|Argentine|Florida|Asian|Oriental|Caribbean|Australian|Cuban|Pharaoh)\s+((?:Woods\s+)?(?:Cockroach(?:es)?|Roach(?:es)?|Termite(?:s)?|Ant(?:s)?|Beetle(?:s)?|Scale|Whitefl(?:y|ies)|Bug(?:s)?))\b/g;
const COMMON_TITLE_PEST_RE = /\b(Chinch\s+Bugs?|Fire\s+Ants?|Carpenter\s+Ants?|Ghost\s+Ants?|Sugar\s+Ants?|Drywood\s+Termites?|Subterranean\s+Termites?|Sod\s+Webworms?|Mole\s+Crickets?|Palmetto\s+Bugs?|Bed\s+Bugs?|Drain\s+Fl(?:y|ies)|Phorid\s+Fl(?:y|ies))\b/g;
const WORD_TOKEN_RE = /[A-Za-z][A-Za-z0-9'-]*/g;

const escapeRe = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lettersOnly = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function isProtectedPlainWord(raw) {
  const low = String(raw || '').trim().toLowerCase();
  return !low || PLAIN_ENGLISH_GUARD_WORDS.has(low) || isCommonEnglishWord(low);
}

function hasDistinctiveCasing(term) {
  if (/[a-z][A-Z]/.test(term) || /\b[A-Z]{2,}\b/.test(term) || /[A-Z][a-z]+-[A-Z]/.test(term) || /[A-Za-z]\d[A-Za-z]/.test(term)) return true;
  const words = term.split(/\s+/).filter(Boolean);
  return words.length >= 2 && words.filter((w) => /^[A-Z]/.test(w)).length >= 2;
}

function opensSentence(text, index) {
  const before = String(text || '').slice(0, index).replace(/[ \t]+$/, '');
  return before === '' || /[.!?\n]$/.test(before);
}

function preserveSentenceCase(term, text, index) {
  if (!term || !opensSentence(text, index)) return term;
  return /^[a-z]/.test(term) ? term[0].toUpperCase() + term.slice(1) : term;
}

function phoneticNorm(raw) {
  return String(raw || '').toLowerCase().replace(/[^a-z]/g, '')
    .replace(/ph/g, 'f')
    .replace(/sh|si(?=[aeiou])|zh/g, 's')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/[cq]/g, 'k')
    .replace(/z/g, 's')
    .replace(/x/g, 'ks')
    .replace(/wh/g, 'w')
    .replace(/y/g, 'i')
    .replace(/(.)\1+/g, '$1');
}

const phoneticSkeleton = (raw) => phoneticNorm(raw).replace(/[aeiou]/g, '').replace(/(.)\1+/g, '$1');

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const prev = Array.from({ length: n + 1 }, (_, j) => j);
  const curr = new Array(n + 1);
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
  }
  return prev[n];
}

function firstCharCompatible(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const pair = `${a}${b}`;
  return pair === 'cs' || pair === 'sc' || pair === 'ck' || pair === 'kc' || pair === 'zs' || pair === 'sz' || pair === 'fp' || pair === 'pf';
}

function addUniqueEntry(map, key, term) {
  if (!key) return;
  const existing = map.get(key);
  if (!existing) { map.set(key, term); return; }
  if (existing !== term && existing !== null) {
    // Same canonical spelling ignoring case keeps earlier (higher-priority catalog) spelling.
    if (existing.toLowerCase() !== term.toLowerCase()) map.set(key, null);
  }
}

function phoneticCandidateOf(term, key, seenKey) {
  if (seenKey.has(key) || /\s|\d/.test(term) || key.length < 6) return null;
  seenKey.add(key);
  return { term, key, norm: phoneticNorm(key), skeleton: phoneticSkeleton(key), first: key[0] };
}

function buildBankSpellingIndex(bankTerms = [], { serviceNames = [] } = {}) {
  const exactMap = new Map();
  const candidates = [];
  const seenKey = new Set();
  for (const raw of bankTerms) {
    const term = String(raw?.term || raw || '').trim();
    const key = lettersOnly(term);
    if (key.length < 4 || /\d{3,}/.test(term) || isProtectedPlainWord(term)) continue;
    addUniqueEntry(exactMap, key, term);
    const cand = phoneticCandidateOf(term, key, seenKey);
    if (cand) candidates.push(cand);
  }
  const phoneticList = candidates.filter((c) => exactMap.get(c.key) !== null);
  const cleanServices = (serviceNames || []).map((s) => String(s || '').trim()).filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  return { exactMap, phoneticList, serviceNames: cleanServices };
}

function findProtectedSpans(text, serviceNames = []) {
  const spans = [];
  const addMatches = (re) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) spans.push([m.index, m.index + m[0].length]);
  };
  addMatches(DEFAULT_SERVICE_PHRASE_RE);
  for (const name of serviceNames) {
    addMatches(new RegExp(`(?<![A-Za-z0-9])${escapeRe(name)}(?![A-Za-z0-9])`, 'gi'));
  }
  return spans;
}

const overlapsSpan = (start, end, spans) => spans.some(([s, e]) => start < e && end > s);

function matchesPhoneticCandidate(query, cand, maxDist, allowShortPrefix) {
  if (Math.abs(cand.key.length - query.key.length) > 2) return false;
  if (!firstCharCompatible(query.key[0], cand.first)) return false;
  const dist = editDistance(query.key, cand.key);
  if (dist > maxDist) return false;
  if (query.norm.length >= 4 && query.norm === cand.norm) return true;
  if (query.skel.length >= 3 && query.skel === cand.skeleton) return true;
  if (query.key.length >= 6 && dist === 1 && query.key[0] === cand.first) return true;
  return allowShortPrefix && cand.key.length <= 7 && query.key.slice(0, 3) === cand.key.slice(0, 3);
}

function findUniquePhoneticMatch(key, phoneticList, { maxDist = 2, allowShortPrefix = false } = {}) {
  if (key.length < 4) return null;
  const query = { key, norm: phoneticNorm(key), skel: phoneticSkeleton(key) };
  const hits = [];
  for (const cand of phoneticList) {
    if (cand.key === key) return cand.term;
    if (matchesPhoneticCandidate(query, cand, maxDist, allowShortPrefix)) hits.push(cand.term);
  }
  return hits.length === 1 ? hits[0] : null;
}

function tokenizePositions(text) {
  const out = [];
  WORD_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = WORD_TOKEN_RE.exec(text)) !== null) {
    out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

function isBlockedCompoundSpan(text, start, end, concatKey) {
  if (concatKey === 'siteone') {
    if (SITE_ONE_BLOCK_BEFORE_RE.test(text.slice(0, start))) return true;
    if (SITE_ONE_BLOCK_AFTER_RE.test(text.slice(end))) return true;
  }
  if (concatKey === 'drywood' && !DRY_WOOD_TERMITE_AFTER_RE.test(text.slice(end))) return true;
  return false;
}

function matchExactCompound(tokens, i, spanLen, text, index) {
  const slice = tokens.slice(i, i + spanLen);
  if (slice.length < spanLen) return null;
  for (let k = 0; k < slice.length - 1; k += 1) {
    if (!/^[ \t-]+$/.test(text.slice(slice[k].end, slice[k + 1].start))) return null;
  }
  const start = slice[0].start;
  const end = slice[slice.length - 1].end;
  const rawSpan = text.slice(start, end);
  const concatKey = slice.map((t) => lettersOnly(t.text)).join('');
  if (concatKey.length < 5 || isProtectedPlainWord(concatKey) || isBlockedCompoundSpan(text, start, end, concatKey)) return null;
  const exact = index.exactMap.get(concatKey);
  if (!exact || rawSpan === exact) return null;
  if (rawSpan.toLowerCase() === exact.toLowerCase() && !hasDistinctiveCasing(exact)) return null;
  return { start, end, heard: rawSpan, spelled: preserveSentenceCase(exact, text, start), kind: 'spacing' };
}

function edgeTokensContribute(slice, targetKey) {
  const keys = slice.map((t) => lettersOnly(t.text));
  const fullDist = editDistance(keys.join(''), targetKey);
  const withoutFirst = editDistance(keys.slice(1).join(''), targetKey);
  const withoutLast = editDistance(keys.slice(0, -1).join(''), targetKey);
  return fullDist < withoutFirst && fullDist < withoutLast;
}

function matchPhoneticCompound(tokens, i, spanLen, text, index) {
  const slice = tokens.slice(i, i + spanLen);
  if (slice.length < spanLen) return null;
  for (let k = 0; k < slice.length - 1; k += 1) {
    if (!/^[ \t-]+$/.test(text.slice(slice[k].end, slice[k + 1].start))) return null;
  }
  const start = slice[0].start;
  const end = slice[slice.length - 1].end;
  const rawSpan = text.slice(start, end);
  const concatKey = slice.map((t) => lettersOnly(t.text)).join('');
  const hasNonEnglishPiece = slice.some((t) => t.text.length >= 3 && !isProtectedPlainWord(t.text));
  if (!hasNonEnglishPiece || concatKey.length < 7 || isProtectedPlainWord(concatKey) || isBlockedCompoundSpan(text, start, end, concatKey)) return null;
  const phonetic = findUniquePhoneticMatch(concatKey, index.phoneticList, { maxDist: 2 });
  if (!phonetic || rawSpan === phonetic || !edgeTokensContribute(slice, lettersOnly(phonetic))) return null;
  return { start, end, heard: rawSpan, spelled: preserveSentenceCase(phonetic, text, start), kind: 'spelling' };
}

function applyReplacements(text, replacements) {
  if (!replacements.length) return text;
  let out = '';
  let cursor = 0;
  for (const r of replacements) {
    out += text.slice(cursor, r.start) + r.spelled;
    cursor = r.end;
  }
  return out + text.slice(cursor);
}

function respaceCompoundBankTerms(text, index, protectedSpans) {
  const tokens = tokenizePositions(text);
  const replacements = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const hit = matchExactCompound(tokens, i, 3, text, index)
      || matchExactCompound(tokens, i, 2, text, index)
      || matchPhoneticCompound(tokens, i, 3, text, index)
      || matchPhoneticCompound(tokens, i, 2, text, index);
    if (!hit || overlapsSpan(hit.start, hit.end, protectedSpans) || hit.heard === hit.spelled) continue;
    replacements.push(hit);
    while (i + 1 < tokens.length && tokens[i + 1].end <= hit.end) i += 1;
  }
  return { text: applyReplacements(text, replacements), fixes: replacements.map(({ heard, spelled, kind }) => ({ heard, spelled, kind })) };
}

function respellSingleBankTokens(text, index, protectedSpans) {
  const tokens = tokenizePositions(text);
  const replacements = [];
  for (const tok of tokens) {
    if (overlapsSpan(tok.start, tok.end, protectedSpans)) continue;
    if (tok.text.length < 4 || isProtectedPlainWord(tok.text)) continue;
    const key = lettersOnly(tok.text);
    const exact = index.exactMap.get(key);
    const target = exact || findUniquePhoneticMatch(key, index.phoneticList, { maxDist: 2, allowShortPrefix: true });
    if (!target) continue;
    const spelled = preserveSentenceCase(target, text, tok.start);
    if (spelled === tok.text) continue;
    if (exact && tok.text.toLowerCase() === target.toLowerCase() && !hasDistinctiveCasing(target)) continue;
    replacements.push({ start: tok.start, end: tok.end, heard: tok.text, spelled, kind: exact ? 'casing' : 'spelling' });
  }
  return { text: applyReplacements(text, replacements), fixes: replacements.map(({ heard, spelled, kind }) => ({ heard, spelled, kind })) };
}

function fixPestNameCasing(text, protectedSpans) {
  const fixes = [];
  let out = text.replace(GERMAN_PEST_RE, (match, gWord, pest, offset, full) => {
    if (overlapsSpan(offset, offset + match.length, protectedSpans)) return match;
    const lead = opensSentence(full, offset) ? 'German' : 'german';
    const next = `${lead} ${pest.toLowerCase()}`;
    if (next === match) return match;
    fixes.push({ heard: match, spelled: next, kind: 'casing' });
    return next;
  });
  out = out.replace(PLACE_PEST_RE, (match, place, pest, offset) => {
    if (overlapsSpan(offset, offset + match.length, protectedSpans)) return match;
    if (!/[A-Z]/.test(pest)) return match;
    const next = `${place} ${pest.toLowerCase()}`;
    if (next === match) return match;
    fixes.push({ heard: match, spelled: next, kind: 'casing' });
    return next;
  });
  out = out.replace(COMMON_TITLE_PEST_RE, (match, phrase, offset, full) => {
    if (overlapsSpan(offset, offset + match.length, protectedSpans)) return match;
    const lower = phrase.toLowerCase();
    const next = opensSentence(full, offset) ? lower[0].toUpperCase() + lower.slice(1) : lower;
    if (next === match) return match;
    fixes.push({ heard: match, spelled: next, kind: 'casing' });
    return next;
  });
  return { text: out, fixes };
}

/**
 * Applies the offline PR C2 bank spelling, spacing, and pest-casing pass.
 * Returns `{ text, fixes: [{ heard, spelled, kind }] }`.
 */
function applyBankSpellingAndCasing(rawText, { bankTerms = [], serviceNames = [], index = null } = {}) {
  const source = String(rawText || '');
  if (!source) return { text: source, fixes: [] };
  const idx = index || buildBankSpellingIndex(bankTerms, { serviceNames });
  const fixes = [];

  const p1 = respaceCompoundBankTerms(source, idx, findProtectedSpans(source, idx.serviceNames));
  fixes.push(...p1.fixes);

  const p2 = respellSingleBankTokens(p1.text, idx, findProtectedSpans(p1.text, idx.serviceNames));
  fixes.push(...p2.fixes);

  const p3 = fixPestNameCasing(p2.text, findProtectedSpans(p2.text, idx.serviceNames));
  fixes.push(...p3.fixes);

  return { text: p3.text, fixes };
}

module.exports = {
  PLAIN_ENGLISH_GUARD_WORDS,
  isProtectedPlainWord,
  buildBankSpellingIndex,
  applyBankSpellingAndCasing,
  _private: { phoneticSkeleton, opensSentence, findProtectedSpans },
};
