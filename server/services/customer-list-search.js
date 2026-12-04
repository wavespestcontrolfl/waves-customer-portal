'use strict';

const {
  cleanSearchInput,
  escapeLikePattern,
  extractPhoneSearchDigits,
  matchesPhoneDigits,
  normalizeSearchText,
} = require('../../shared/search-query.cjs');

// Customer-directory search stays accent-sensitive because the application
// does not require PostgreSQL's optional unaccent extension. Lower-casing and
// removing punctuation still makes Unicode names, apostrophes, and hyphens
// behave consistently without changing identity data.
const NAME_CHARACTERS = /[^\p{L}\p{N}]+/gu;

function normalizedSearch(value) {
  return cleanSearchInput(value);
}

function customerSearchTerms(value) {
  return normalizedSearch(value).match(/[\p{L}\p{N}]+/gu) || [];
}

function normalizedNameSearch(value) {
  return normalizedSearch(value)
    .toLowerCase()
    .replace(NAME_CHARACTERS, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

function compactNameSearch(value) {
  return normalizedNameSearch(value).replace(/\s+/gu, '');
}

function nameCols(tableAlias = 'customers') {
  const first = `regexp_replace(lower(COALESCE(${tableAlias}.first_name, '')), '[^[:alnum:]]+', '', 'g')`;
  const last = `regexp_replace(lower(COALESCE(${tableAlias}.last_name, '')), '[^[:alnum:]]+', '', 'g')`;
  return {
    first,
    last,
    forward: `(${first} || ${last})`,
    reverse: `(${last} || ${first})`,
    hasFull: `(${first} <> '' AND ${last} <> '')`,
  };
}

const BASE_SEARCH_COLUMNS = [
  'first_name',
  'last_name',
  'phone',
  'email',
  'address_line1',
  'city',
  'company_name',
  'state',
  'zip',
  'profile_label',
];

const SECONDARY_CONTACT_TEXT_COLUMNS = [
  'secondary_phone',
  'secondary_contact_name',
  'service_contact_name',
  'service_contact_phone',
  'service_contact2_name',
  'service_contact2_phone',
  'service_contact3_name',
  'service_contact3_phone',
];

const BASE_NAME_COLUMNS = [
  'first_name',
  'last_name',
  'company_name',
];

const SECONDARY_CONTACT_NAME_COLUMNS = [
  'secondary_contact_name',
  'service_contact_name',
  'service_contact2_name',
  'service_contact3_name',
];

const SHORT_NAME_TOKEN_RE = /^\p{L}{1,2}$/u;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SECONDARY_CONTACT_PHONE_COLUMNS = [
  'secondary_phone',
  'service_contact_phone',
  'service_contact2_phone',
  'service_contact3_phone',
];

function buildSearchableTextSql(tableAlias, secondaryContacts) {
  const cols = [
    'first_name', 'last_name', 'company_name', 'phone', 'email',
    'address_line1', 'address_line2', 'city', 'state', 'zip',
    'account_id', 'profile_label',
    ...(secondaryContacts ? SECONDARY_CONTACT_TEXT_COLUMNS : []),
  ];
  return `CONCAT_WS(' ', ${cols.map((col) => `${tableAlias}.${col}`).join(', ')})`;
}

function phoneDigitsExpr(tableAlias, col) {
  return `regexp_replace(COALESCE(${tableAlias}.${col}, ''), '[^0-9]', '', 'g')`;
}

const FORMATTED_PHONE_SPAN_RE = /(?:\+?1[\s.\-]?)?(?:\(\d{3}\)[\s.\-]?\d{3}[\s.\-]?\d{4}|\(\d{3}\)[\s.\-]?\d{3,4}|\d{3}[\s.\-]\d{3}[\s.\-]\d{4}|\d{3}[\s.\-]\d{3,4})/g;

function extractCustomerMixedUnits(search) {
  const units = [];
  const remaining = search.replace(FORMATTED_PHONE_SPAN_RE, (span) => {
    const digits = span.replace(/\D/g, '');
    const norm = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
    if (norm.length >= 6) {
      units.push({ text: span.trim(), phoneDigits: norm, formattedPhone: true });
      return ' ';
    }
    return span;
  });
  for (const term of customerSearchTerms(remaining)) {
    const digits = /^\d{3,}$/.test(term)
      ? (term.length === 11 && term.startsWith('1') ? term.slice(1) : term)
      : '';
    units.push({ text: term, phoneDigits: digits, formattedPhone: false });
  }
  return units;
}

function addPhoneDigitsClauses(builder, tableAlias, digits, secondaryContacts, method = 'orWhereRaw') {
  const cols = ['phone', ...(secondaryContacts ? SECONDARY_CONTACT_PHONE_COLUMNS : [])];
  const pattern = `%${escapeLikePattern(digits)}%`;
  cols.forEach((col, idx) => {
    const fn = idx === 0 ? method : 'orWhereRaw';
    builder[fn](`${phoneDigitsExpr(tableAlias, col)} LIKE ? ESCAPE '\\'`, [pattern]);
  });
}

// `homes`: also match any active home of the customer (office searches only:
// a technician's search must not reveal a customer's other homes).
// `secondaryContacts`: also match secondary_phone/name & service_contact*
// phone/name (admin-only: never enabled for technician tokens).
function applyCustomerSearchFilter(query, value, {
  homes = false,
  secondaryContacts = false,
  tableAlias = 'customers',
} = {}) {
  const search = normalizedSearch(value);
  if (!search) return query;

  const contains = `%${escapeLikePattern(search)}%`;
  const compactName = compactNameSearch(search);
  const compactContains = compactName ? `%${escapeLikePattern(compactName)}%` : null;
  const phoneOnlyDigits = extractPhoneSearchDigits(search);
  const textSql = buildSearchableTextSql(tableAlias, secondaryContacts);
  const cols = nameCols(tableAlias);
  const directColumns = [
    ...BASE_SEARCH_COLUMNS,
    ...(secondaryContacts ? SECONDARY_CONTACT_TEXT_COLUMNS : []),
  ];

  return query.where(function customerSearchWhere() {
    directColumns.forEach((column, index) => {
      const method = index === 0 ? 'whereRaw' : 'orWhereRaw';
      this[method](`COALESCE(${tableAlias}.${column}::text, '') ILIKE ? ESCAPE '\\'`, [contains]);
    });
    this.orWhereRaw(`COALESCE(${tableAlias}.account_id::text, '') ILIKE ? ESCAPE '\\'`, [contains])
      .orWhereRaw(`CONCAT_WS(' ', ${tableAlias}.first_name, ${tableAlias}.last_name) ILIKE ? ESCAPE '\\'`, [contains])
      .orWhereRaw(`${textSql} ILIKE ? ESCAPE '\\'`, [contains]);

    const mixedUnits = extractCustomerMixedUnits(search);
    const nameScopedShortTokens = mixedUnits.length > 1 && !/\d/.test(search);
    const hasShortNameToken = nameScopedShortTokens
      && mixedUnits.some((unit) => !unit.phoneDigits && SHORT_NAME_TOKEN_RE.test(unit.text));
    const hasSingleCharToken = nameScopedShortTokens
      && mixedUnits.some((unit) => !unit.phoneDigits && unit.text.length === 1);

    // Compact name matching treats punctuation and whitespace as separators,
    // so O'Neill/O-Neill/ONeill and Anne-Marie/Anne Marie can find each other.
    // When whitespace separates a short initial/prefix token:
    // - keep surname compact matching (so "O Neill" finds "ONeill" and "De La Cruz"
    //   finds "Delacruz-Smith"),
    // - keep full-name prefix compact matching when no 1-char initial is present
    //   (so "Elena De La Cru" finds "Elena Delacruz-Smith"),
    // - skip broad first-name compact matching for 1-char initials so "Ann A"
    //   cannot falsely match "Anna Smith".
    if (compactContains) {
      if (!(hasShortNameToken && /\s/.test(search))) {
        this.orWhereRaw(`${cols.forward} ILIKE ? ESCAPE '\\'`, [compactContains])
          .orWhereRaw(`${cols.reverse} ILIKE ? ESCAPE '\\'`, [compactContains]);
      } else {
        this.orWhereRaw(`${cols.last} ILIKE ? ESCAPE '\\'`, [compactContains]);
        if (!hasSingleCharToken) {
          const compactPrefix = `${escapeLikePattern(compactName)}%`;
          this.orWhereRaw(`${cols.forward} LIKE ? ESCAPE '\\'`, [compactPrefix])
            .orWhereRaw(`${cols.reverse} LIKE ? ESCAPE '\\'`, [compactPrefix]);
        }
      }
    }

    // All-token / mixed name+phone fallback: preserve accents/original tokens
    // for Postgres ILIKE, while extracting formatted phone spans for digit match.
    // On digit-free multi-word queries (e.g. "John c" or "John cr"), 1-2 letter
    // tokens match word-start within a single contact identity group (primary name
    // or one secondary contact slot) so initials never cross contacts or false-match
    // ".com" emails, cities, or street names ("Creek").
    const nameGroups = [
      BASE_NAME_COLUMNS,
      ...(secondaryContacts ? SECONDARY_CONTACT_NAME_COLUMNS.map((col) => [col]) : []),
    ];
    const groupSql = (group) => `CONCAT_WS(' ', ${group.map((col) => `COALESCE(${tableAlias}.${col}::text, '')`).join(', ')})`;
    if (mixedUnits.length > 1) {
      const firstAnchor = mixedUnits.find((u) => !u.phoneDigits && !SHORT_NAME_TOKEN_RE.test(u.text)) || mixedUnits[0];
      const allNamesHay = groupSql(nameGroups.flat());
      this.orWhere(function customerSearchAllUnits() {
        mixedUnits.forEach((unit) => {
          const isShortNameToken = nameScopedShortTokens
            && !unit.phoneDigits
            && SHORT_NAME_TOKEN_RE.test(unit.text);
          if (isShortNameToken) {
            const stateMatch = unit.text.length === 2;
            if (firstAnchor && firstAnchor !== unit && !firstAnchor.phoneDigits) {
              const a = escapeRegex(firstAnchor.text);
              const b = escapeRegex(unit.text);
              const forward = `\\m${a}[[:alnum:]]*[^[:alnum:]]+.*\\m${b}`;
              const reverse = `\\m${b}[[:alnum:]]*[^[:alnum:]]+.*\\m${a}`;
              const anchorStart = `\\m${a}`;
              const shortStart = `\\m${b}`;
              this.where(function customerSearchDistinctNameWords() {
                nameGroups.forEach((group, idx) => {
                  const hay = groupSql(group);
                  const fn = idx === 0 ? 'where' : 'orWhere';
                  this[fn](function distinctInContactGroup() {
                    this.whereRaw(`${hay} ~* ?`, [forward])
                      .orWhereRaw(`${hay} ~* ?`, [reverse])
                      .orWhere(function anchorOutsideAllNames() {
                        this.whereRaw(`NOT (${allNamesHay} ~* ?)`, [anchorStart])
                          .whereRaw(`${hay} ~* ?`, [shortStart]);
                      });
                  });
                });
                if (stateMatch) {
                  this.orWhereRaw(`LOWER(COALESCE(${tableAlias}.state, '')) = LOWER(?)`, [unit.text]);
                }
              });
            } else {
              const pattern = `\\m${escapeRegex(unit.text)}`;
              this.where(function customerSearchShortNameUnit() {
                nameGroups.forEach((group, idx) => {
                  const fn = idx === 0 ? 'whereRaw' : 'orWhereRaw';
                  this[fn](`${groupSql(group)} ~* ?`, [pattern]);
                });
                if (stateMatch) {
                  this.orWhereRaw(`LOWER(COALESCE(${tableAlias}.state, '')) = LOWER(?)`, [unit.text]);
                }
              });
            }
            return;
          }
          this.where(function customerSearchUnit() {
            if (unit.text) {
              this.whereRaw(`${textSql} ILIKE ? ESCAPE '\\'`, [`%${escapeLikePattern(unit.text)}%`]);
            }
            if (unit.phoneDigits && unit.phoneDigits.length >= 3) {
              addPhoneDigitsClauses(this, tableAlias, unit.phoneDigits, secondaryContacts, unit.text ? 'orWhereRaw' : 'whereRaw');
            }
          });
        });
      });

      // Preserve non-contiguous primary-address token searches with short suffixes
      // (e.g. "Oak Rd" -> "100 Oak Grove Rd"), including for technicians (homes: false).
      if (hasShortNameToken) {
        const primaryAddrSql = `CONCAT_WS(' ', ${tableAlias}.address_line1, ${tableAlias}.address_line2, ${tableAlias}.city, ${tableAlias}.state, ${tableAlias}.zip)`;
        this.orWhere(function customerSearchPrimaryAddressTokens() {
          mixedUnits.forEach((unit) => {
            this.whereRaw(`${primaryAddrSql} ~* ?`, [`\\m${escapeRegex(unit.text)}`]);
          });
        });
      }
    }

    if (phoneOnlyDigits.length >= 3) {
      addPhoneDigitsClauses(this, tableAlias, phoneOnlyDigits, secondaryContacts, 'orWhereRaw');
    }

    // Any active home of the customer, not only the address on the customer
    // row: a second home's street finds its owner too.
    const home = homes ? homeMatch(search, tableAlias) : null;
    if (home) this.orWhereRaw(`EXISTS (SELECT 1 FROM customer_properties cp WHERE ${home.sql})`, home.bindings);
  });
}

// An active home of the customer whose address holds every search word:
// pure numeric tokens stay whole-word (so "Apt 5" never matches ZIP 34205 or
// "Apt 52"), while word tokens match by word-start prefix (so "100 Sun" finds
// "100 Sundial Pl" while typing).
function homeMatch(value, tableAlias = 'customers') {
  const terms = customerSearchTerms(normalizedSearch(value));
  if (!terms.length) return null;
  const homeText = "CONCAT_WS(' ', cp.address_line1, cp.address_line2, cp.city, cp.state, cp.zip)";
  return {
    sql: `cp.customer_id = ${tableAlias}.id AND cp.active AND ${terms.map(() => `${homeText} ~* ?`).join(' AND ')}`,
    bindings: terms.map((term) => (/^\d+$/.test(term) ? `\\m${term}\\M` : `\\m${term}`)),
  };
}

// The address of the home the search matched, so a customer found through a
// second home shows that home, not the address on the customer row. The
// primary home first; NULL when no home matched or there is no search.
function matchedHomeAddressSql(knex, value, { homes = false, tableAlias = 'customers' } = {}) {
  const home = homes === true && value ? homeMatch(value, tableAlias) : null;
  if (!home) return knex.raw('NULL::text as matched_home_address');
  return knex.raw(`(SELECT CONCAT_WS(', ', cp.address_line1, NULLIF(cp.address_line2, ''), cp.city)
    FROM customer_properties cp WHERE ${home.sql}
    ORDER BY cp.is_primary DESC NULLS LAST, cp.id LIMIT 1) as matched_home_address`, home.bindings);
}

function applyPhoneOrder(query, phoneDigits, { secondaryContacts = false, tableAlias = 'customers' } = {}) {
  const primaryExpr = phoneDigitsExpr(tableAlias, 'phone');
  const suffix = `%${escapeLikePattern(phoneDigits)}`;
  const contains = `%${escapeLikePattern(phoneDigits)}%`;
  const clauses = [
    `WHEN ${primaryExpr} = ? OR RIGHT(${primaryExpr}, 10) = ? THEN 0`,
    `WHEN ${primaryExpr} LIKE ? ESCAPE '\\' THEN 1`,
    `WHEN ${primaryExpr} LIKE ? ESCAPE '\\' THEN 2`,
  ];
  const bindings = [phoneDigits, phoneDigits, suffix, contains];

  if (secondaryContacts) {
    const secondaryExpr = phoneDigitsExpr(tableAlias, 'secondary_phone');
    clauses.push(`WHEN ${secondaryExpr} LIKE ? ESCAPE '\\' THEN 3`);
    bindings.push(contains);
    const serviceExprs = ['service_contact_phone', 'service_contact2_phone', 'service_contact3_phone']
      .map((col) => `${phoneDigitsExpr(tableAlias, col)} LIKE ? ESCAPE '\\'`);
    clauses.push(`WHEN ${serviceExprs.join(' OR ')} THEN 4`);
    bindings.push(contains, contains, contains);
  }
  const fallback = secondaryContacts ? 5 : 3;
  query.orderByRaw(`CASE ${clauses.join(' ')} ELSE ${fallback} END ASC`, bindings);
}

function applyCustomerNameOrder(query, value, direction = 'asc', {
  secondaryContacts = false,
  tableAlias = 'customers',
} = {}) {
  const dir = direction === 'desc' ? 'DESC' : 'ASC';
  const phoneOnlyDigits = extractPhoneSearchDigits(value);
  const cols = nameCols(tableAlias);

  if (phoneOnlyDigits.length >= 3) {
    applyPhoneOrder(query, phoneOnlyDigits, { secondaryContacts, tableAlias });
  } else {
    const compactName = compactNameSearch(value);
    const words = normalizedNameSearch(value).split(' ').filter(Boolean);
    if (compactName) {
      const exact = compactName;
      const prefix = `${escapeLikePattern(compactName)}%`;
      const contains = `%${escapeLikePattern(compactName)}%`;
      const bindings = [exact, exact, exact, exact, prefix, prefix, prefix, prefix, contains, contains];
      let twoWordClause = '';
      let fallbackTier = 7;
      if (words.length === 2) {
        const w1 = `${escapeLikePattern(words[0])}%`;
        const w2 = `${escapeLikePattern(words[1])}%`;
        twoWordClause = `WHEN ${cols.hasFull} AND ((${cols.first} LIKE ? ESCAPE '\\' AND ${cols.last} LIKE ? ESCAPE '\\') OR (${cols.last} LIKE ? ESCAPE '\\' AND ${cols.first} LIKE ? ESCAPE '\\')) THEN 7`;
        bindings.push(w1, w2, w1, w2);
        fallbackTier = 8;
      }
      query.orderByRaw(`
        CASE
          WHEN ${cols.hasFull} AND (${cols.forward} = ? OR ${cols.reverse} = ?) THEN 0
          WHEN ${cols.last} = ? THEN 1
          WHEN ${cols.first} = ? THEN 2
          WHEN ${cols.hasFull} AND (${cols.forward} LIKE ? ESCAPE '\\' OR ${cols.reverse} LIKE ? ESCAPE '\\') THEN 3
          WHEN ${cols.last} LIKE ? ESCAPE '\\' THEN 4
          WHEN ${cols.first} LIKE ? ESCAPE '\\' THEN 5
          WHEN ${cols.forward} LIKE ? ESCAPE '\\' OR ${cols.reverse} LIKE ? ESCAPE '\\' THEN 6
          ${twoWordClause}
          ELSE ${fallbackTier}
        END ASC
      `, bindings);
    }
  }

  return query
    .orderByRaw(`LOWER(NULLIF(BTRIM(${tableAlias}.first_name), '')) ${dir} NULLS LAST`)
    .orderByRaw(`LOWER(NULLIF(BTRIM(${tableAlias}.last_name), '')) ${dir} NULLS LAST`)
    .orderBy(`${tableAlias}.id`, 'asc');
}

function applyStableCustomerOrder(query, tableAlias = 'customers') {
  return query
    .orderByRaw(`LOWER(NULLIF(BTRIM(${tableAlias}.first_name), '')) ASC NULLS LAST`)
    .orderByRaw(`LOWER(NULLIF(BTRIM(${tableAlias}.last_name), '')) ASC NULLS LAST`)
    .orderBy(`${tableAlias}.id`, 'asc');
}

const CONTACT_SLOTS = [
  { kind: 'secondary', baseLabel: 'Secondary phone', phoneCol: 'secondary_phone', nameCol: 'secondary_contact_name' },
  { kind: 'service_contact', baseLabel: 'Service contact', phoneCol: 'service_contact_phone', nameCol: 'service_contact_name' },
  { kind: 'service_contact_2', baseLabel: 'Service contact', phoneCol: 'service_contact2_phone', nameCol: 'service_contact2_name' },
  { kind: 'service_contact_3', baseLabel: 'Service contact', phoneCol: 'service_contact3_phone', nameCol: 'service_contact3_name' },
];

function formatContactLabel(baseLabel, name) {
  const cleanName = cleanSearchInput(name);
  return cleanName ? `${baseLabel} (${cleanName})` : baseLabel;
}

function buildSlotMatch(row, slot) {
  return {
    kind: slot.kind,
    label: formatContactLabel(slot.baseLabel, row[slot.nameCol]),
    phone: row[slot.phoneCol] || null,
    name: cleanSearchInput(row[slot.nameCol]) || null,
  };
}

function matchContactByPhone(row, phoneDigits) {
  if (matchesPhoneDigits(row.phone, phoneDigits)) {
    return { kind: 'primary', label: 'Primary phone', phone: row.phone, name: null };
  }
  const hit = CONTACT_SLOTS.find((slot) => matchesPhoneDigits(row[slot.phoneCol], phoneDigits));
  return hit ? buildSlotMatch(row, hit) : null;
}

function matchContactByName(row, cleaned) {
  const queryWords = normalizeSearchText(cleaned).split(' ').filter(Boolean);
  if (!queryWords.length) return null;
  const primaryHay = normalizeSearchText(`${row.first_name || ''} ${row.last_name || ''} ${row.company_name || ''}`);
  if (queryWords.every((t) => primaryHay.includes(t))) return null;
  const hit = CONTACT_SLOTS.find((slot) => {
    const slotName = normalizeSearchText(row[slot.nameCol]);
    return Boolean(slotName) && queryWords.every((t) => slotName.includes(t));
  });
  return hit ? buildSlotMatch(row, hit) : null;
}

// Admin-only helper: identifies which phone/contact slot matched a search so
// SMS/Call pickers can label Secondary / Service contact hits and never
// silently substitute the primary account phone.
function resolveMatchedContact(row, query) {
  if (!row || !query) return null;
  const cleaned = cleanSearchInput(query);
  if (!cleaned) return null;

  const mixedUnits = extractCustomerMixedUnits(cleaned);
  const phoneOnly = extractPhoneSearchDigits(cleaned);
  const explicitPhoneUnit = mixedUnits.find(
    (u) => u.phoneDigits && (u.formattedPhone || u.phoneDigits.length >= 7),
  );
  const phoneDigits = phoneOnly.length >= 3 ? phoneOnly : (explicitPhoneUnit?.phoneDigits || '');

  return phoneDigits ? matchContactByPhone(row, phoneDigits) : matchContactByName(row, cleaned);
}

module.exports = {
  applyCustomerNameOrder,
  applyCustomerSearchFilter,
  applyStableCustomerOrder,
  compactNameSearch,
  customerSearchTerms,
  escapeLikePattern,
  matchedHomeAddressSql,
  normalizedNameSearch,
  normalizedSearch,
  resolveMatchedContact,
};
