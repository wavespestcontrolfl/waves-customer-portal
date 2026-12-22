'use strict';

// Words typed on the Promises screen, as a filter on listOpenCommitments' query
// (aliases cc, cl, cu). Every word must appear in the customer's name, the
// promise, its kind or the staff note. A number also finds the call's contact
// number and the callback number the caller gave.
const { parseMixedSearch, escapeLikePattern } = require('../../shared/search-query.cjs');

const MAX_SEARCH_LENGTH = 100;

// Compared the way normalizeSearchText treats the typed words: lower case, plain
// letters for the accents staff meet in names, one space for any punctuation.
const TEXT_SQL = `regexp_replace(translate(lower(concat_ws(' ', cu.first_name, cu.last_name, cc.description, cc.human_note, cc.kind)),
  'áàâãäéèêëíìîïóòôõöúùûüñç', 'aaaaaeeeeiiiiooooouuuunc'), '[^[:alnum:]]+', ' ', 'g')`;
const PHONES_SQL = `concat_ws(' ',
  regexp_replace(CASE WHEN cl.direction LIKE 'outbound%' THEN cl.to_phone ELSE cl.from_phone END, '[^0-9]', '', 'g'),
  regexp_replace(cl.metadata->'gpt_live'->>'callback_phone', '[^0-9]', '', 'g'))`;

// `phones`: whether this reader may see phone numbers. A technician may not
// (redactTechnicianCallWords), so a number must not find a row for them.
function applyCommitmentSearch(builder, { text, phones = false } = {}) {
  for (const unit of parseMixedSearch(text).searchUnits) {
    builder.where(function anyField() {
      this.whereRaw(`${TEXT_SQL} LIKE ?`, [`%${escapeLikePattern(unit.text)}%`]);
      if (phones && unit.phoneDigits) this.orWhereRaw(`${PHONES_SQL} LIKE ?`, [`%${unit.phoneDigits}%`]);
    });
  }
  return builder;
}

module.exports = { applyCommitmentSearch, MAX_SEARCH_LENGTH };
