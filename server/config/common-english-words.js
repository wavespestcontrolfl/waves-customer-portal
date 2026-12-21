/**
 * Bundled common English lexicon + regular inflection/URL filter (no runtime /usr/share/dict).
 */
const { words: COMMON_WORDS_RAW } = require('./common-english-words.json');
const URL_AND_JUNK_WORDS = new Set([
  'http', 'https', 'www', 'com', 'org', 'gov', 'edu', 'net', 'html', 'htm', 'php', 'asp', 'jsp', 'pdf',
  'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'json', 'xml', 'csv', 'css', 'mailto', 'nbsp', 'amp',
  'quot', 'apos', 'edis', 'ifas', 'flvc', 'wikipedia', 'gardeningsolutions', 'ufl', 'youtube', 'youtu',
  'google', 'facebook', 'instagram', 'tiktok', 'linkedin', 'twilio', 'stripe', 'railway', 'github',
  'localhost', 'index', 'article', 'page', 'href', 'src', 'utm', 'medium', 'campaign', 'content',
  'null', 'undefined', 'true', 'false', 'nan', 'todo', 'note', 'notes', 'example', 'sample',
]);
const COMMON_ENGLISH_WORDS = new Set(String(COMMON_WORDS_RAW || '').split(/\s+/).filter(Boolean));
const SIMPLE_SUFFIXES = [
  [5, 'ies', 'y'], [5, 'ied', 'y'], [5, 'es', ''], [5, 'es', 'e'], [5, 'ed', ''], [5, 'ed', 'e'],
  [6, 'ing', ''], [6, 'ing', 'e'], [5, 'er', ''], [5, 'er', 'e'], [6, 'est', ''], [6, 'est', 'e'],
  [5, 'ly', ''], [7, 'ness', ''], [7, 'ment', ''],
];
const DOUBLED_SUFFIX_LENS = [[5, 'ed', 3], [6, 'ing', 4], [5, 'er', 3], [6, 'est', 4]];

function stemCandidates(w) {
  const out = [];
  if (w.endsWith('s') && !w.endsWith('ss')) out.push(w.slice(0, -1));
  for (const [minLen, suffix, repl] of SIMPLE_SUFFIXES) {
    if (w.length >= minLen && w.endsWith(suffix)) out.push(`${w.slice(0, -suffix.length)}${repl}`);
  }
  for (const [minLen, suffix, drop] of DOUBLED_SUFFIX_LENS) {
    if (w.length >= minLen && w.endsWith(suffix) && w[w.length - drop] === w[w.length - drop - 1]) out.push(w.slice(0, -drop));
  }
  return out;
}

function isCommonEnglishWord(rawWord) {
  const w = String(rawWord || '').trim().toLowerCase();
  if (!w || URL_AND_JUNK_WORDS.has(w) || COMMON_ENGLISH_WORDS.has(w)) return true;
  if (w.length < 4) return false;
  return stemCandidates(w).some((c) => COMMON_ENGLISH_WORDS.has(c));
}

module.exports = { COMMON_ENGLISH_WORDS, URL_AND_JUNK_WORDS, isCommonEnglishWord };
