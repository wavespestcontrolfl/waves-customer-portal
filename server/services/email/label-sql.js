// Gmail's own labels say what a stored message is.
const hasLabelSql = (...labels) => `jsonb_exists_any(COALESCE(label_ids, '[]'::jsonb), ARRAY[${labels.map((label) => `'${label}'`).join(', ')}])`;
// A draft is stored like any other message, but nobody sent it: shown in a conversation, or given
// to the AI as history, it reads as an answer the customer never got. Gmail's SENT label wins.
const NOT_A_DRAFT_SQL = `(NOT ${hasLabelSql('DRAFT')} OR ${hasLabelSql('SENT')})`;

module.exports = { hasLabelSql, NOT_A_DRAFT_SQL };
