'use strict';

// Shared search normalization, tokenization, phone-digit extraction, and
// token-AND matching for both Express (server) and React (client).
//
// Keeping one module guarantees server endpoints and browser pickers treat
// accents, curly apostrophes, iOS invisible paste characters, phone formatting,
// and multi-word queries identically.

// Zero-width, directional/bidi (iOS Contacts/Messages paste), and BOM chars.
const INVISIBLE_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const CURLY_APOSTROPHE_RE = /[\u2018\u2019\u201B\u2032]/g;
const CURLY_QUOTE_RE = /[\u201C\u201D]/g;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const PHONE_ONLY_RE = /^[+\d\s().\-]+$/;
// Recognizes formatted phone spans inside mixed queries ("smith (941) 555-1234",
// "john 941-555-1234", "jane 555-1234") without touching plain house numbers
// like "smith 1450".
const FORMATTED_PHONE_SPAN_RE = /(?:\+?1[\s.\-]?)?(?:\(\d{3}\)[\s.\-]?\d{3}[\s.\-]?\d{4}|\(\d{3}\)[\s.\-]?\d{3,4}|\d{3}[\s.\-]\d{3}[\s.\-]\d{4}|\d{3}[\s.\-]\d{3,4})/g;

function cleanSearchInput(value) {
  return String(value ?? '')
    .replace(/\u00A0/g, ' ')
    .replace(INVISIBLE_CHARS_RE, '')
    .normalize('NFKC')
    .replace(CURLY_APOSTROPHE_RE, "'")
    .replace(CURLY_QUOTE_RE, '"')
    .trim()
    .replace(/\s+/gu, ' ');
}

function stripAccents(value) {
  return cleanSearchInput(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalizeSearchText(value) {
  return stripAccents(value)
    .toLowerCase()
    .replace(NON_ALNUM_RE, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function compactSearchText(value) {
  return normalizeSearchText(value).replace(/\s+/g, '');
}

// Joins hyphenated/apostrophe words ("Bi-Monthly" -> "bimonthly",
// "O'Brien" -> "obrien") while preserving word boundaries across spaces.
function joinHyphenApostropheText(value) {
  return stripAccents(value)
    .toLowerCase()
    .replace(/[-']+/g, '')
    .replace(NON_ALNUM_RE, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function tokenizeSearch(value) {
  const norm = normalizeSearchText(value);
  return norm ? norm.split(' ') : [];
}

function escapeLikePattern(value) {
  return String(value ?? '').replace(/[\\%_]/g, '\\$&');
}

function digitsOnly(value) {
  return cleanSearchInput(value).replace(/\D/g, '');
}

function stripLeadingUsOne(digits) {
  const d = String(digits ?? '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
}

function isPhoneOnlyQuery(value) {
  const cleaned = cleanSearchInput(value);
  return Boolean(cleaned) && PHONE_ONLY_RE.test(cleaned) && digitsOnly(cleaned).length >= 3;
}

function extractPhoneSearchDigits(value) {
  if (!isPhoneOnlyQuery(value)) return '';
  return stripLeadingUsOne(digitsOnly(value));
}

function parseMixedSearch(value) {
  const cleaned = cleanSearchInput(value);
  const normalized = normalizeSearchText(cleaned);
  const tokens = normalized ? normalized.split(' ') : [];
  const phoneOnlyDigits = extractPhoneSearchDigits(cleaned);
  if (!cleaned) {
    return { cleaned: '', normalized: '', tokens: [], phoneOnlyDigits: '', searchUnits: [] };
  }
  if (phoneOnlyDigits) {
    return {
      cleaned,
      normalized,
      tokens,
      phoneOnlyDigits,
      searchUnits: [{ text: normalized, phoneDigits: phoneOnlyDigits, phoneOnly: true }],
    };
  }

  const units = [];
  const remaining = cleaned.replace(FORMATTED_PHONE_SPAN_RE, (span) => {
    const d = stripLeadingUsOne(span.replace(/\D/g, ''));
    if (d.length >= 6) {
      units.push({ text: normalizeSearchText(span), phoneDigits: d, phoneOnly: false });
      return ' ';
    }
    return span;
  });

  for (const tok of tokenizeSearch(remaining)) {
    const digits = /^\d{3,}$/.test(tok) ? stripLeadingUsOne(tok) : '';
    units.push({ text: tok, phoneDigits: digits, phoneOnly: false });
  }
  return { cleaned, normalized, tokens, phoneOnlyDigits: '', searchUnits: units };
}

function matchesWordStartInOrder(words, tokens) {
  if (!tokens.length) return true;
  let cursor = 0;
  for (const tok of tokens) {
    let found = -1;
    for (let i = cursor; i < words.length; i += 1) {
      if (words[i].startsWith(tok)) {
        found = i;
        break;
      }
    }
    if (found === -1) return false;
    cursor = found + 1;
  }
  return true;
}

function matchesAllWordStarts(words, tokens) {
  return tokens.every((tok) => words.some((word) => word.startsWith(tok)));
}

function countWordStartHits(words, tokens) {
  let hits = 0;
  for (const tok of tokens) {
    if (words.some((word) => word.startsWith(tok))) hits += 1;
  }
  return hits;
}

function matchesAllTokensInText(normText, tokens) {
  return tokens.every((tok) => normText.includes(tok));
}

function matchesPhoneDigits(recordPhone, queryDigits) {
  if (!queryDigits) return false;
  const raw = digitsOnly(recordPhone);
  if (!raw) return false;
  return raw.includes(queryDigits) || stripLeadingUsOne(raw).includes(queryDigits);
}

function matchesRecordQuery(fields, query, { phones = [] } = {}) {
  const parsed = parseMixedSearch(query);
  if (!parsed.cleaned) return true;
  if (!parsed.searchUnits.length) return false;

  const rawJoined = (fields || []).filter(Boolean).join(' ');
  const textHay = normalizeSearchText(rawJoined);
  const joinedHay = joinHyphenApostropheText(rawJoined);
  const compactHay = textHay.replace(/\s+/g, '');
  const phoneList = (phones || []).filter(Boolean);

  if (parsed.phoneOnlyDigits) {
    if (phoneList.some((p) => matchesPhoneDigits(p, parsed.phoneOnlyDigits))) return true;
    return textHay.includes(parsed.phoneOnlyDigits) || compactHay.includes(parsed.phoneOnlyDigits);
  }

  return parsed.searchUnits.every((unit) => {
    const unitCompact = unit.text ? unit.text.replace(/\s+/g, '') : '';
    const textHit = unit.text && (
      textHay.includes(unit.text)
      || joinedHay.includes(unit.text)
      || (unitCompact.length >= 4 && compactHay.includes(unitCompact))
    );
    if (textHit) return true;
    return Boolean(unit.phoneDigits && phoneList.some((p) => matchesPhoneDigits(p, unit.phoneDigits)));
  });
}

module.exports = {
  INVISIBLE_CHARS_RE,
  cleanSearchInput,
  stripAccents,
  normalizeSearchText,
  compactSearchText,
  joinHyphenApostropheText,
  tokenizeSearch,
  escapeLikePattern,
  digitsOnly,
  stripLeadingUsOne,
  isPhoneOnlyQuery,
  extractPhoneSearchDigits,
  parseMixedSearch,
  matchesWordStartInOrder,
  matchesAllWordStarts,
  countWordStartHits,
  matchesAllTokensInText,
  matchesPhoneDigits,
  matchesRecordQuery,
};
