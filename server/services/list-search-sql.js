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

// Dictation ends a phrase like a sentence ("Smith."): drop that, but keep an initial ("J.").
function stripSentenceEnd(word) {
  return SINGLE_INITIAL_DOT_RE.test(word) ? word : word.replace(/[.!?\u2026]+$/u, '');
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
    const text = stripSentenceEnd(rawWord.replace(/^[,;:()]+|[,;:()]+$/g, ''));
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

function shortNameWordText(text) {
  if (SINGLE_INITIAL_DOT_RE.test(text)) return text.slice(0, 1);
  return SHORT_NAME_TOKEN_RE.test(text) ? text : '';
}

function resolveNameGroups(nameExprs, nameGroups) {
  if (Array.isArray(nameGroups) && nameGroups.length) {
    return nameGroups.filter((g) => Array.isArray(g) && g.length);
  }
  return Array.isArray(nameExprs) && nameExprs.length ? [nameExprs] : [];
}

function groupHaystackSql(group) {
  return `translate(CONCAT_WS(' ', ${group.map((expr) => `COALESCE(${expr}::text, '')`).join(', ')}), '${SQL_CURLY_FROM}', '${SQL_CURLY_TO}')`;
}

function addNameWordStartOrClauses(builder, groups, token) {
  const pattern = `\\m${escapeRegex(token)}`;
  groups.forEach((group, idx) => {
    const fn = idx === 0 ? 'whereRaw' : 'orWhereRaw';
    builder[fn](`${groupHaystackSql(group)} ~* ?`, [pattern]);
  });
}

function addDistinctNameWordsClause(builder, groups, anchorToken, shortToken) {
  const a = escapeRegex(anchorToken);
  const b = escapeRegex(shortToken);
  const forward = `\\m${a}[[:alnum:]]*[^[:alnum:]]+.*\\m${b}`;
  const reverse = `\\m${b}[[:alnum:]]*[^[:alnum:]]+.*\\m${a}`;
  const anchorStart = `\\m${a}`;
  const shortStart = `\\m${b}`;
  const allNamesHay = groupHaystackSql(groups.flat());
  builder.where(function distinctNameWords() {
    groups.forEach((group, idx) => {
      const hay = groupHaystackSql(group);
      const fn = idx === 0 ? 'where' : 'orWhere';
      this[fn](function distinctInGroup() {
        // Either anchor + short token match two DISTINCT words in this name group
        // ("Joren c" -> "Joren Corwin", NOT "Chris C" -> "Chris Halstead"),
        // OR anchor is not a name word in ANY name group (e.g. "pest Li" where
        // "pest" matched service_type, NOT reviewer "Chris Smith" + customer "Dana Cole")
        // and short token starts a word in this name group.
        this.whereRaw(`${hay} ~* ?`, [forward])
          .orWhereRaw(`${hay} ~* ?`, [reverse])
          .orWhere(function anchorOutsideAllNames() {
            this.whereRaw(`NOT (${allNamesHay} ~* ?)`, [anchorStart])
              .whereRaw(`${hay} ~* ?`, [shortStart]);
          });
      });
    });
  });
}

function addSameFieldWordsOrClauses(builder, exprs, units) {
  const firstAnchor = units.find((u) => !u.phoneDigits && !shortNameWordText(u.text)) || units[0];
  exprs.forEach((expr, idx) => {
    const fn = idx === 0 ? 'where' : 'orWhere';
    const colSql = `translate(COALESCE(${expr}::text, ''), '${SQL_CURLY_FROM}', '${SQL_CURLY_TO}')`;
    builder[fn](function allUnitsInSingleField() {
      units.forEach((unit) => {
        const shortWord = shortNameWordText(unit.text);
        if (shortWord && firstAnchor && firstAnchor !== unit && !firstAnchor.phoneDigits) {
          const a = escapeRegex(shortNameWordText(firstAnchor.text) || firstAnchor.text);
          const b = escapeRegex(shortWord);
          this.where(function distinctInSingleField() {
            this.whereRaw(`${colSql} ~* ?`, [`\\m${a}[[:alnum:]]*[^[:alnum:]]+.*\\m${b}`])
              .orWhereRaw(`${colSql} ~* ?`, [`\\m${b}[[:alnum:]]*[^[:alnum:]]+.*\\m${a}`]);
          });
        } else {
          this.whereRaw(`${colSql} ~* ?`, [`\\m${escapeRegex(unit.text)}`]);
        }
      });
    });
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
 * When `nameExprs` (or `nameGroups`) is provided on a digit-free multi-word
 * query (e.g. "John c" or "John cr"), 1-2 letter tokens match word-start on
 * distinct name words only so initials/short surname prefixes never false-match
 * "Pest Control", "Lawn Care", ".com" emails, street names ("Creek"), or
 * self-match the first name ("Chris C" vs "Chris Smith"). Mixed searches like
 * "pest Li" and whole-phrase searches like "call me" / "Main St" stay preserved.
 */
function applyListSearch(query, rawSearch, {
  nameExprs = [],
  nameGroups = null,
  textExprs = [],
  phoneExprs = [],
  unitExistsSqls = [],
  anyColumnValues = null,
} = {}) {
  const { cleaned, phoneOnlyDigits, units } = extractListSearchUnits(rawSearch);
  if (!cleaned || !units.length) return query;

  const groups = resolveNameGroups(nameExprs, nameGroups);
  const nameScopedShortWords = units.length > 1 && groups.length > 0 && !/\d/.test(cleaned);
  const hasShortNameWord = nameScopedShortWords
    && units.some((unit) => !unit.phoneDigits && Boolean(shortNameWordText(unit.text)));

  return query.where(function listSearchOuter() {
    if (phoneOnlyDigits.length >= 3) {
      const fullPattern = `%${escapeLikePattern(cleaned)}%`;
      if (textExprs.length) addTextOrClauses(this, textExprs, fullPattern);
      if (phoneExprs.length) addPhoneDigitsOrClauses(this, phoneExprs, phoneOnlyDigits, !textExprs.length);
      if (unitExistsSqls.length) addUnitExistsClauses(this, unitExistsSqls, fullPattern);
    } else {
      const firstAnchor = units.find((u) => !u.phoneDigits && !shortNameWordText(u.text)) || units[0];
      this.where(function listSearchAllUnits() {
        units.forEach((unit) => {
          const shortWord = nameScopedShortWords && !unit.phoneDigits
            ? shortNameWordText(unit.text)
            : '';
          if (shortWord) {
            if (firstAnchor && firstAnchor !== unit && !firstAnchor.phoneDigits) {
              addDistinctNameWordsClause(this, groups, shortNameWordText(firstAnchor.text) || firstAnchor.text, shortWord);
            } else {
              this.where(function listSearchShortNameUnit() {
                addNameWordStartOrClauses(this, groups, shortWord);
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
      // Preserve searches where all words appear in a single prose/address/service field
      // (e.g. "call me" in "please call or text me", or "Main St" in address), plus
      // separator-insensitive compound surnames ("De La Cruz" -> "Delacruz-Smith",
      // "O Neill" -> "ONeill") without letting 1-char initials self-match first names.
      // Exclude email/phone columns so "Chris C" cannot match "chris.halstead@example.com".
      if (hasShortNameWord && (textExprs.length || unitExistsSqls.length)) {
        const nameExprSet = new Set(groups.flat());
        const nonNameExprs = textExprs.filter(
          (expr) => !nameExprSet.has(expr) && !/CONCAT_WS|email|phone|endpoint/i.test(expr),
        );
        const fullPattern = `%${escapeLikePattern(cleaned)}%`;
        const compact = cleaned.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        const hasSingleChar = units.some((u) => !u.phoneDigits && shortNameWordText(u.text).length === 1);
        const compactNameExprs = compact.length >= 4
          ? [...nameExprSet].filter((expr) => !hasSingleChar || !/first_name/i.test(expr))
          : [];
        this.orWhere(function listSearchSingleFieldOrPhrase() {
          if (nonNameExprs.length) {
            addSameFieldWordsOrClauses(this, nonNameExprs, units);
            if (textExprs.length) {
              this.orWhere(function listSearchWholePhrase() {
                addTextOrClauses(this, textExprs, fullPattern);
              });
            }
          } else if (textExprs.length) {
            addTextOrClauses(this, textExprs, fullPattern);
          }
          if (compactNameExprs.length) {
            const compactPattern = `%${escapeLikePattern(compact)}%`;
            compactNameExprs.forEach((expr) => {
              this.orWhereRaw(
                `regexp_replace(lower(COALESCE(${expr}::text, '')), '[^[:alnum:]]+', '', 'g') LIKE ? ESCAPE '\\'`,
                [compactPattern],
              );
            });
          }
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
