'use strict';

const {
  cleanSearchInput,
  escapeLikePattern,
  extractPhoneSearchDigits,
  stripLeadingUsOne,
} = require('../../shared/search-query.cjs');

const FORMATTED_PHONE_SPAN_RE = /(^|[^\p{L}\p{N}\-])((?:\+?1[\s.\-]?)?(?:\(\d{3}\)[\s.\-]?\d{3}[\s.\-]?\d{4}|\(\d{3}\)[\s.\-]?\d{3,4}|\d{3}[\s.\-]\d{3}[\s.\-]\d{4}|\d{3}[\s.\-]\d{3,4}))(?=$|[^\p{L}\p{N}\-])/gu;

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
    const text = rawWord.replace(/^[,;:()]+|[,;:()]+$/g, '');
    if (!text) continue;
    const bareDigits = text.replace(/\D/g, '');
    const phoneDigits = /^\+?[\d\-().]+$/.test(text) && bareDigits.length >= 3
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

function addUnitExistsClauses(builder, unitExistsSqls, pattern) {
  for (const sql of unitExistsSqls) {
    builder.orWhereRaw(sql, [pattern]);
  }
}

/**
 * Shared token-AND + LIKE-escaped + E.164/digit-normalized search predicate
 * for admin daily list queries.
 */
function applyListSearch(query, rawSearch, {
  textExprs = [],
  phoneExprs = [],
  unitExistsSqls = [],
  anyColumnValues = null,
} = {}) {
  const { cleaned, phoneOnlyDigits, units } = extractListSearchUnits(rawSearch);
  if (!cleaned || !units.length) return query;

  return query.where(function listSearchOuter() {
    if (phoneOnlyDigits.length >= 3) {
      const fullPattern = `%${escapeLikePattern(cleaned)}%`;
      if (textExprs.length) addTextOrClauses(this, textExprs, fullPattern);
      if (phoneExprs.length) addPhoneDigitsOrClauses(this, phoneExprs, phoneOnlyDigits, !textExprs.length);
      if (unitExistsSqls.length) addUnitExistsClauses(this, unitExistsSqls, fullPattern);
    } else {
      this.where(function listSearchAllUnits() {
        units.forEach((unit) => {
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
