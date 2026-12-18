// The operator's customer link on a call (call_log.metadata.customer_link_override,
// written by PUT /admin/call-recordings/calls/:id/customer). An EXPLICIT UNLINK is
// an override whose customer_id is null: call_log.customer_id is NULL on purpose,
// and every automatic re-attribution — the hourly call-log relink sweep, ads
// attribution recovery — must leave that decision alone. One predicate, so the
// two readers cannot drift (Codex #3764 r1 P1 + r2 P2).
const NOT_EXPLICITLY_UNLINKED_SQL = "(((metadata -> 'customer_link_override') IS NULL OR (metadata -> 'customer_link_override' ->> 'customer_id') IS NOT NULL) AND COALESCE(metadata->>'onsiteContact', 'false') <> 'true')";

const notStandaloneSmsSql = (table = '') => {
  const col = table ? `${table}.metadata` : 'metadata';
  return `(COALESCE(${col}->>'standalone_contact', 'false') <> 'true' AND COALESCE(${col}->>'onsite_contact', 'false') <> 'true')`;
};

const notStandaloneCallSql = (table = '') => {
  const col = table ? `${table}.metadata` : 'metadata';
  const src = table ? `${table}.source` : 'source';
  return `(COALESCE(${col}->>'onsiteContact', 'false') <> 'true' AND COALESCE(${col}->>'standaloneContact', 'false') <> 'true' AND COALESCE(${src}, '') <> 'admin-onsite')`;
};

function parseMetaObj(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function isStandaloneMessageRow(row) {
  if (!row || row.customer_id) return false;
  const msg = parseMetaObj(row.metadata);
  if (msg.standalone_contact === true || msg.onsite_contact === true) return true;
  const conv = parseMetaObj(row.conv_metadata);
  return conv.standalone_contact === true || conv.onsite_contact === true;
}

module.exports = {
  NOT_EXPLICITLY_UNLINKED_SQL, notStandaloneSmsSql, notStandaloneCallSql, parseMetaObj, isStandaloneMessageRow,
};
