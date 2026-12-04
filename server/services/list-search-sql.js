'use strict';

const {
  cleanSearchInput,
  escapeLikePattern,
  extractPhoneSearchDigits,
  stripLeadingUsOne,
} = require('../../shared/search-query.cjs');

const FORMATTED_PHONE_SPAN_RE = /(^|[^\p{L}\p{N}\-])((?:\+?1[\s.\-]?)?(?:\(\d{3}\)[\s.\-]?\d{3}[\s.\-]?\d{4}|\(\d{3}\)[\s.\-]?\d{3,4}|\d{3}[\s.\-]\d{3}[\s.\-]\d{4}|\d{3}[\s.\-]\d{3,4}))(?=$|[^\p{L}\p{N}\-])/gu;
const SHORT_NAME_TOKEN_RE = /^\p{L}{1,2}$/u;
const SINGLE_INITIAL_DOT_RE = /^(\p{L})\.$/u;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractListSearchUnits(rawSearch) {
  const cleaned = cleanSearchInput(rawSearch);
  if (!cleaned) return { cleaned: '', phoneOnlyDigits: '', units: [] };

  const phoneOnlyDigits = extractPhoneSearchDigits(cleaned);
  if (phoneOnlyDigits.length >= 3) {
    return {
      cleaned,
      phoneOnlyDigits,
      units: [{ text: cleaned, phoneDigits: phoneOnlyDigits }],
    };
  }

  const units = [];
  const remaining = cleaned.replace(FORMATTED_PHONE_SPAN_RE, (full, prefix, span) => {
    const digits = stripLeadingUsOne(span.replace(/\D/g, ''));
    if (digits.length >= 6) {
      units.push({ text: span.trim(), phoneDigits: digits });
      return `${prefix} `;
    }
    return full;
  });

  for (const rawWord of remaining.split(/\s+/)) {
    const stripped = rawWord.replace(/^[,;:()]+|[,;:()]+$/g, '');
    const text = SINGLE_INITIAL_DOT_RE.test(stripped) ? stripped.slice(0, 1) : stripped;
    if (!text) continue;
    const bareDigits = text.replace(/\D/g, '');
    const phoneDigits = /^\+?[\d\-().]+$/.test(text) && bareDigits.length >= 4
      ? stripLeadingUsOne(bareDigits)
      : '';
    units.push({ text, phoneDigits });
  }
  if (!units.length) {
    units.push({ text: cleaned, phoneDigits: '' });
  }
  return { cleaned, phoneOnlyDigits: '', units };
}

// Normalize curly apostrophes/quotes on the stored column to match cleanSearchInput().
const SQL_CURLY_FROM = '\u2018\u2019\u201B\u2032\u201C\u201D';
const SQL_CURLY_TO = "''''''''\"\"";

function addPhoneDigitsOrClauses(builder, phoneExprs, digits, startWithWhere = false) {
  const pattern = `%${escapeLikePattern(digits)}%`;
  phoneExprs.forEach((expr, idx) => {
    const fn = startWithWhere && idx === 0 ? 'whereRaw' : 'orWhereRaw';
    builder[fn](`regexp_replace(COALESCE(${expr}, ''), '[^0-9]', '', 'g') LIKE ? ESCAPE '\\'`, [pattern]);
  });
}

function addTextOrClauses(builder, textExprs, pattern) {
  textExprs.forEach((expr, idx) => {
    const fn = idx === 0 ? 'whereRaw' : 'orWhereRaw';
    builder[fn](`translate(COALESCE(${expr}::text, ''), '${SQL_CURLY_FROM}', '${SQL_CURLY_TO}') ILIKE ? ESCAPE '\\'`, [pattern]);
  });
}

function addNameWordStartOrClauses(builder, nameExprs, token) {
  const pattern = `\\m${escapeRegex(token)}`;
  nameExprs.forEach((expr, idx) => {
    const fn = idx === 0 ? 'whereRaw' : 'orWhereRaw';
    builder[fn](`translate(COALESCE(${expr}::text, ''), '${SQL_CURLY_FROM}', '${SQL_CURLY_TO}') ~* ?`, [pattern]);
  });
}

function addDistinctNameWordsClause(builder, nameExprs, tokenA, tokenB) {
  const a = escapeRegex(tokenA);
  const b = escapeRegex(tokenB);
  const nameHaystack = `translate(CONCAT_WS(' ', ${nameExprs.map((expr) => `COALESCE(${expr}::text, '')`).join(', ')}), '${SQL_CURLY_FROM}', '${SQL_CURLY_TO}')`;
  const forward = `\\m${a}[[:alnum:]]*[^[:alnum:]]+.*\\m${b}`;
  const reverse = `\\m${b}[[:alnum:]]*[^[:alnum:]]+.*\\m${a}`;
  builder.where(function distinctNameWords() {
    this.whereRaw(`${nameHaystack} ~* ?`, [forward])
      .orWhereRaw(`${nameHaystack} ~* ?`, [reverse]);
  });
}

function addUnitExistsClauses(builder, unitExistsSqls, pattern) {
  for (const sql of unitExistsSqls) {
    builder.orWhereRaw(sql, [pattern]);
  }
}

/**
 * Shared token-AND + LIKE-escaped + E.164/digit-normalized search predicate
 * for admin daily list queries.
 *
 * When `nameExprs` is provided on a digit-free multi-word query (e.g. "John c"
 * or "John cr"), 1-2 letter tokens match word-start on distinct name words only
 * so initials/short surname prefixes never false-match "Pest Control", "Lawn Care",
 * ".com" emails, street names ("Creek"), or self-match the first name ("Chris C"
 * vs "Chris Smith"). Whole-phrase matches (e.g. "call me", "Main St") remain
 * preserved on searchable text fields.
 */
function applyListSearch(query, rawSearch, {
  nameExprs = [],
  textExprs = [],
  phoneExprs = [],
  unitExistsSqls = [],
  anyColumnValues = null,
} = {}) {
  const { cleaned, phoneOnlyDigits, units } = extractListSearchUnits(rawSearch);
  if (!cleaned || !units.length) return query;

  const nameScopedShortTokens = units.length > 1 && nameExprs.length > 0 && !/\d/.test(cleaned);
  const hasShortNameToken = nameScopedShortTokens
    && units.some((unit) => !unit.phoneDigits && SHORT_NAME_TOKEN_RE.test(unit.text));

  return query.where(function listSearchOuter() {
    if (phoneOnlyDigits.length >= 3) {
      const fullPattern = `%${escapeLikePattern(cleaned)}%`;
      if (textExprs.length) addTextOrClauses(this, textExprs, fullPattern);
      if (phoneExprs.length) addPhoneDigitsOrClauses(this, phoneExprs, phoneOnlyDigits, !textExprs.length);
      if (unitExistsSqls.length) addUnitExistsClauses(this, unitExistsSqls, fullPattern);
    } else {
      const firstAnchor = units.find((u) => !u.phoneDigits && !SHORT_NAME_TOKEN_RE.test(u.text)) || units[0];
      this.where(function listSearchAllUnits() {
        units.forEach((unit) => {
          const isShortNameToken = nameScopedShortTokens
            && !unit.phoneDigits
            && SHORT_NAME_TOKEN_RE.test(unit.text);
          if (isShortNameToken) {
            if (firstAnchor && firstAnchor !== unit && !firstAnchor.phoneDigits) {
              addDistinctNameWordsClause(this, nameExprs, firstAnchor.text, unit.text);
            } else {
              this.where(function listSearchShortNameUnit() {
                addNameWordStartOrClauses(this, nameExprs, unit.text);
              });
            }
            return;
          }
          const pattern = `%${escapeLikePattern(unit.text)}%`;
          this.where(function listSearchUnit() {
            if (textExprs.length) addTextOrClauses(this, textExprs, pattern);
            if (unit.phoneDigits.length >= 3 && phoneExprs.length) {
              addPhoneDigitsOrClauses(this, phoneExprs, unit.phoneDigits, !textExprs.length);
            }
            if (unitExistsSqls.length) addUnitExistsClauses(this, unitExistsSqls, pattern);
          });
        });
      });
      // Preserve whole-phrase searches containing short words (e.g. "call me", "Main St").
      if (hasShortNameToken && (textExprs.length || unitExistsSqls.length)) {
        const fullPattern = `%${escapeLikePattern(cleaned)}%`;
        this.orWhere(function listSearchWholePhrase() {
          if (textExprs.length) addTextOrClauses(this, textExprs, fullPattern);
          if (unitExistsSqls.length) addUnitExistsClauses(this, unitExistsSqls, fullPattern);
        });
      }
    }
    if (anyColumnValues?.col && Array.isArray(anyColumnValues.values) && anyColumnValues.values.length) {
      this.orWhereRaw(`${anyColumnValues.col} = ANY(?::text[])`, [anyColumnValues.values]);
    }
  });
}

module.exports = {
  applyListSearch,
  extractListSearchUnits,
};
