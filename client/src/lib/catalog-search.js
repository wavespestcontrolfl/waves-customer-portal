import {
  cleanSearchInput,
  countWordStartHits,
  joinHyphenApostropheText,
  matchesAllTokensInText,
  matchesAllWordStarts,
  matchesWordStartInOrder,
  normalizeSearchText,
  tokenizeSearch,
} from '@search-query';

function scoreDiscountMatch(discount, queryNorm, queryJoined, tokens, formatLabel) {
  const nameNorm = normalizeSearchText(discount?.name);
  const nameJoined = joinHyphenApostropheText(discount?.name);
  const nameWords = nameNorm ? nameNorm.split(' ') : [];
  const nameJoinedWords = nameJoined ? nameJoined.split(' ') : [];
  const titleWordHits = Math.max(
    countWordStartHits(nameWords, tokens),
    countWordStartHits(nameJoinedWords, tokens),
  );

  if (
    nameNorm === queryNorm
    || nameNorm.startsWith(queryNorm)
    || nameJoined === queryJoined
    || nameJoined.startsWith(queryJoined)
  ) return { tier: 0, titleWordHits };
  if (
    matchesWordStartInOrder(nameWords, tokens)
    || matchesWordStartInOrder(nameJoinedWords, tokens)
  ) return { tier: 1, titleWordHits };
  if (
    matchesAllWordStarts(nameWords, tokens)
    || matchesAllWordStarts(nameJoinedWords, tokens)
    || matchesAllTokensInText(nameNorm, tokens)
    || matchesAllTokensInText(nameJoined, tokens)
  ) return { tier: 2, titleWordHits };

  const extraRaw = [
    discount?.description,
    discount?.promo_code,
    typeof formatLabel === 'function' ? formatLabel(discount) : '',
  ].filter(Boolean).join(' ');
  const fullNorm = `${nameNorm} ${normalizeSearchText(extraRaw)}`.trim();
  const fullJoined = `${nameJoined} ${joinHyphenApostropheText(extraRaw)}`.trim();
  if (
    matchesAllTokensInText(fullNorm, tokens)
    || matchesAllTokensInText(fullJoined, tokens)
  ) return { tier: 3, titleWordHits };
  return null;
}

/**
 * Multi-word, punctuation/accent-safe, title-first ranking for discount pickers.
 * Preserves input order when query is empty or scores tie.
 */
export function rankDiscounts(discounts, query, formatLabel = null) {
  const list = Array.isArray(discounts) ? discounts : [];
  const cleaned = cleanSearchInput(query);
  if (!cleaned) return list;
  const queryNorm = normalizeSearchText(cleaned);
  const queryJoined = joinHyphenApostropheText(cleaned);
  const tokens = tokenizeSearch(cleaned);
  if (!tokens.length) return [];

  return list
    .map((discount, index) => ({
      discount,
      index,
      score: scoreDiscountMatch(discount, queryNorm, queryJoined, tokens, formatLabel),
    }))
    .filter((entry) => entry.score != null)
    .sort(
      (a, b) => (a.score.tier - b.score.tier)
        || (b.score.titleWordHits - a.score.titleWordHits)
        || (a.index - b.index),
    )
    .map((entry) => entry.discount);
}
