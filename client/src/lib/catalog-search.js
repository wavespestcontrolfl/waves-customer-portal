import { cleanSearchInput, stripAccents } from '@search-query';

const DISCOUNT_TOKEN_RE = /\$\d+(?:\.\d+)?|\d+\.\d+%?|\d+%|\$|%|[\p{L}\p{N}]+/gu;
const PRODUCT_TOKEN_RE = /\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?){2}|\d+\.\d+%?|\d+%|[\p{L}\p{N}]+(?:\/[\p{L}\p{N}]+)+|[\p{L}\p{N}]+/gu;
const AMOUNT_TOKEN_RE = /^(\$)?(\d+(?:\.\d+)?)?(%)?$/;
const NPK_GRADE_RE = /^\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?){2}$/;

export function tokenizeCatalogText(value, { joinHyphenApostrophe = false, allowCurrency = false } = {}) {
  let text = stripAccents(value).toLowerCase().replace(/[\u2010-\u2015\u2212]/g, '-');
  if (!allowCurrency) {
    text = text.replace(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)/g, '$1-$2-$3');
  }
  if (joinHyphenApostrophe) {
    text = text.replace(/'+/g, '').replace(/([^\d])-+|-+([^\d])/g, '$1$2');
  }
  if (allowCurrency) {
    text = text
      .replace(/(\d{1,3}(?:,\d{3})+)(?!\d)/g, (m) => m.replace(/,/g, ''))
      .replace(/(?:[−-]\s*)?\$\s*\.(\d+)/g, ' $0.$1 ')
      .replace(/(?:[−-]\s*)?\$\s*(\d+(?:\.\d+)?)/g, ' $$$1 ')
      .replace(/(^|[^\p{L}\p{N}])(\d+(?:\.\d+)?)\$(?!\d)/gu, '$1 $$$2 ');
  }
  text = text
    .replace(/(^|[^\d])\.(\d+)\s*%/g, '$1 0.$2% ')
    .replace(/(\d+(?:\.\d+)?)\s*%/g, ' $1% ')
    .replace(/(^|[^\d])\.(\d+)/g, '$1 0.$2 ');
  return text.match(allowCurrency ? DISCOUNT_TOKEN_RE : PRODUCT_TOKEN_RE) || [];
}

function parseAmountToken(token) {
  const m = AMOUNT_TOKEN_RE.exec(token);
  if (!m) return null;
  const [, dollar, digits, percent] = m;
  if ((!dollar && !percent && !digits) || (dollar && percent)) return null;
  const raw = digits || '';
  return {
    unit: dollar || percent || '',
    raw,
    num: raw ? Number(raw) : null,
    hasDot: raw.includes('.'),
  };
}

function matchUnitAmount(qAmt, hAmt) {
  if (!hAmt || hAmt.unit !== qAmt.unit) return false;
  if (!qAmt.raw) return true;
  if (!hAmt.raw) return false;
  if (hAmt.num === qAmt.num) return true;
  return qAmt.unit !== '%' && hAmt.raw.startsWith(qAmt.raw);
}

export function catalogTokenMatches(hayToken, queryToken, { wordStart = false } = {}) {
  if (NPK_GRADE_RE.test(queryToken)) {
    return NPK_GRADE_RE.test(hayToken) && hayToken.startsWith(queryToken);
  }
  const qAmt = parseAmountToken(queryToken);
  const hAmt = parseAmountToken(hayToken);

  if (qAmt?.unit) return matchUnitAmount(qAmt, hAmt);
  if (qAmt?.hasDot) {
    return Boolean(hAmt?.raw && (hAmt.num === qAmt.num || hAmt.raw.startsWith(qAmt.raw)));
  }
  if (qAmt?.raw && hAmt?.raw) return hAmt.raw.startsWith(qAmt.raw);
  return wordStart ? hayToken.startsWith(queryToken) : hayToken.includes(queryToken);
}

export function matchesCatalogInOrder(hayTokens, queryTokens) {
  let cursor = 0;
  for (const tok of queryTokens) {
    const found = hayTokens.findIndex(
      (h, i) => i >= cursor && catalogTokenMatches(h, tok, { wordStart: true }),
    );
    if (found === -1) return false;
    cursor = found + 1;
  }
  return true;
}

export function matchesAllCatalogTokens(hayTokens, queryTokens, opts) {
  return queryTokens.every((tok) => hayTokens.some((h) => catalogTokenMatches(h, tok, opts)));
}

function countExactAmountHits(hayTokens, queryTokens) {
  return queryTokens.filter((tok) => {
    const qAmt = parseAmountToken(tok);
    if (!qAmt?.raw) return false;
    return hayTokens.some((h) => {
      const hAmt = parseAmountToken(h);
      return Boolean(hAmt?.raw && (!qAmt.unit || hAmt.unit === qAmt.unit) && hAmt.num === qAmt.num);
    });
  }).length;
}

function fallbackDiscountAmountText(discount) {
  const amt = Number(discount?.amount);
  if (!Number.isFinite(amt) || amt <= 0) return '';
  if (discount.discount_type === 'percentage' || discount.discount_type === 'variable_percentage') return `${amt}%`;
  if (discount.discount_type === 'fixed_amount' || discount.discount_type === 'variable_amount') return `$${amt}`;
  return '';
}

function scoreDiscountMatch(discount, queryText, queryJoinedText, queryTokens, formatLabel) {
  const nameTokens = tokenizeCatalogText(discount?.name, { allowCurrency: true });
  const nameJoinedTokens = tokenizeCatalogText(discount?.name, { joinHyphenApostrophe: true, allowCurrency: true });
  const nameText = nameTokens.join(' ');
  const nameJoinedText = nameJoinedTokens.join(' ');
  const titleWordHits = Math.max(
    queryTokens.filter((t) => nameTokens.some((h) => catalogTokenMatches(h, t, { wordStart: true }))).length,
    queryTokens.filter((t) => nameJoinedTokens.some((h) => catalogTokenMatches(h, t, { wordStart: true }))).length,
  );

  const labelText = typeof formatLabel === 'function' ? formatLabel(discount) : '';
  const storedAmount = /\bcustom\b/i.test(labelText) ? '' : fallbackDiscountAmountText(discount);
  const extraFields = [
    discount?.description,
    discount?.promo_code,
    storedAmount || labelText,
  ].filter(Boolean);
  const fullTokens = [
    ...nameTokens,
    ...extraFields.flatMap((field) => tokenizeCatalogText(field, { allowCurrency: true })),
  ];
  const fullJoinedTokens = [
    ...nameJoinedTokens,
    ...extraFields.flatMap((field) => tokenizeCatalogText(field, { joinHyphenApostrophe: true, allowCurrency: true })),
  ];
  const exactAmountHits = Math.max(
    countExactAmountHits(fullTokens, queryTokens),
    countExactAmountHits(fullJoinedTokens, queryTokens),
  );

  const matchesName = matchesAllCatalogTokens(nameTokens, queryTokens)
    || matchesAllCatalogTokens(nameJoinedTokens, queryTokens);
  if (matchesName && (nameText.startsWith(queryText) || nameJoinedText.startsWith(queryJoinedText))) {
    return { tier: 0, titleWordHits, exactAmountHits };
  }
  if (matchesCatalogInOrder(nameTokens, queryTokens) || matchesCatalogInOrder(nameJoinedTokens, queryTokens)) {
    return { tier: 1, titleWordHits, exactAmountHits };
  }
  if (
    matchesAllCatalogTokens(nameTokens, queryTokens, { wordStart: true })
    || matchesAllCatalogTokens(nameJoinedTokens, queryTokens, { wordStart: true })
    || matchesName
  ) return { tier: 2, titleWordHits, exactAmountHits };

  if (
    matchesAllCatalogTokens(fullTokens, queryTokens)
    || matchesAllCatalogTokens(fullJoinedTokens, queryTokens)
  ) return { tier: 3, titleWordHits, exactAmountHits };

  return null;
}

/**
 * Multi-word, punctuation/accent-safe, unit-aware, title-first ranking for discount pickers.
 * Preserves input order when query is empty or scores tie.
 */
export function rankDiscounts(discounts, query, formatLabel = null) {
  const list = Array.isArray(discounts) ? discounts : [];
  const cleaned = cleanSearchInput(query);
  if (!cleaned) return list;
  const queryTokens = tokenizeCatalogText(cleaned, { allowCurrency: true });
  if (!queryTokens.length) return [];
  const queryText = queryTokens.join(' ');
  const queryJoinedText = tokenizeCatalogText(cleaned, { joinHyphenApostrophe: true, allowCurrency: true }).join(' ');

  return list
    .map((discount, index) => ({
      discount,
      index,
      score: scoreDiscountMatch(discount, queryText, queryJoinedText, queryTokens, formatLabel),
    }))
    .filter((entry) => entry.score != null)
    .sort(
      (a, b) => (b.score.exactAmountHits - a.score.exactAmountHits)
        || (a.score.tier - b.score.tier)
        || (b.score.titleWordHits - a.score.titleWordHits)
        || (a.index - b.index),
    )
    .map((entry) => entry.discount);
}
