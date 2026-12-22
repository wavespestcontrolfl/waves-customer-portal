// Phone → "does any LIVE customer record know this number?" — the single
// identity mechanism shared by the pre-connect voice screen (known-caller
// bypass) and the admin spam-disposition guard. One column set, one query.
//
// Column set = the call pipeline's CONTACT_MATCH_PHONE_COLS (primary phone +
// the three service-contact slots it records spouses/tenants into) plus
// secondary_phone — identical to call-recording-processor's identityPhoneCols.
// Never a subset: a number the pipeline would attribute to a customer must
// also be one we refuse to hard-block and one the screen lets through.
const { toE164, phoneIdentityKey } = require('./phone');

const KNOWN_CALLER_PHONE_COLS = [
  'phone',
  'service_contact_phone',
  'service_contact2_phone',
  'service_contact3_phone',
  'secondary_phone',
];
const DIRECT_CALLER_PHONE_COLS = ['phone', 'secondary_phone'];
const SLOT_CALLER_PHONE_COLS = ['service_contact_phone', 'service_contact2_phone', 'service_contact3_phone'];

// Canonical phoneIdentityKey SQL expression (mirrors server/utils/phone.js):
// NANP (1+10 digits, or bare 10 digits without leading '+') -> 10 digits;
// any other country/leading-'+' number -> '+' || digits, never conflating
// 10-digit international numbers (e.g. '+4412345678') with NANP '4412345678'.
function canonPhoneExprSql(expr) {
  const digits = `regexp_replace(COALESCE(${expr}, ''), '[^0-9]', '', 'g')`;
  return `(CASE
    WHEN ${digits} = '' THEN ''
    WHEN ${digits} ~ '^1[0-9]{10}$' THEN right(${digits}, 10)
    WHEN left(btrim(COALESCE(${expr}, '')), 1) <> '+' AND length(${digits}) = 10 THEN ${digits}
    ELSE '+' || ${digits}
  END)`;
}

const CANON_ELEM_KEY_SQL = canonPhoneExprSql("elem->>'phone_key'");

const UNCONFIRMED_SMS_AUTO_LINK_SQL = `NOT (
  EXISTS (
    SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(service_preferences->'auto_linked_sms_slot_phones') = 'array'
        THEN service_preferences->'auto_linked_sms_slot_phones' ELSE '[]'::jsonb END
    ) elem WHERE ${CANON_ELEM_KEY_SQL} = ?
  )
  AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(service_preferences->'office_confirmed_slot_phones') = 'array'
        THEN service_preferences->'office_confirmed_slot_phones' ELSE '[]'::jsonb END
    ) elem WHERE ${CANON_ELEM_KEY_SQL} = ?
      AND COALESCE(elem->>'by', '') <> '' AND COALESCE(elem->>'at', '') <> ''
  )
)`;

function phoneDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

// 10-digit national key (drops a leading country 1); '' when unparseable.
function customerPhoneLookupKey(value) {
  const normalized = toE164(value);
  const digits = phoneDigits(normalized || value);
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  return digits;
}

// Stored-number lookup (ALL saved customer phone columns, including unconfirmed
// SMS auto-linked slots): used by messaging safeguards (missed-call text-back,
// cold-text auto-reply, SMS spam-tag) so automated stranger texts never target a
// saved household number.
async function knownCallerCustomers(dbLike, phone, columns, limit, timeoutMs) {
  const key = customerPhoneLookupKey(phone);
  if (!key) return [];
  const keys = key.length === 10 ? [key, `1${key}`] : [key];
  const placeholder = keys.map(() => '?').join(', ');
  const frag = KNOWN_CALLER_PHONE_COLS
    .map((col) => `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g') IN (${placeholder})`)
    .join(' OR ');
  let query = dbLike('customers')
    .select(columns)
    .whereNull('deleted_at')
    .whereRaw(`(${frag})`, KNOWN_CALLER_PHONE_COLS.flatMap(() => keys));
  if (timeoutMs) query = query.timeout(timeoutMs, { cancel: true });
  const rows = await query.limit(limit);
  return rows || [];
}

// Voice-eligible caller predicate: compares canonical phoneIdentityKey on BOTH
// stored phone columns and auto_linked/office_confirmed metadata so unverified
// inbound texts and cross-country numbers never collide or bypass voice screening.
function voiceKnownCallerPhoneClause(rawPhone, directCols = DIRECT_CALLER_PHONE_COLS) {
  const canonKey = phoneIdentityKey(String(rawPhone || ''));
  if (!canonKey) return null;
  const colMatchSql = (cols) => cols
    .map((col) => `${canonPhoneExprSql(col)} = ?`)
    .join(' OR ');
  return {
    sql: `((${colMatchSql(directCols)}) OR ((${colMatchSql(SLOT_CALLER_PHONE_COLS)}) AND ${UNCONFIRMED_SMS_AUTO_LINK_SQL}))`,
    bindings: [
      ...directCols.map(() => canonKey),
      ...SLOT_CALLER_PHONE_COLS.map(() => canonKey),
      canonKey,
      canonKey,
    ],
  };
}

async function voiceKnownCallerCustomers(dbLike, phone, columns, limit, timeoutMs) {
  const clause = voiceKnownCallerPhoneClause(phone, DIRECT_CALLER_PHONE_COLS);
  if (!clause) return [];
  let query = dbLike('customers')
    .select(columns)
    .whereNull('deleted_at')
    .whereRaw(clause.sql, clause.bindings);
  if (timeoutMs) query = query.timeout(timeoutMs, { cancel: true });
  const rows = await query.limit(limit);
  return rows || [];
}

async function findKnownCallerCustomer(dbLike, phone, columns = ['id', 'first_name', 'last_name'], timeoutMs) {
  const rows = await knownCallerCustomers(dbLike, phone, columns, 1, timeoutMs);
  return rows[0] || null;
}

async function findOnlyKnownCallerCustomer(dbLike, phone, columns = ['id']) {
  const rows = await knownCallerCustomers(dbLike, phone, columns, 2);
  return rows.length === 1 ? rows[0] : null;
}

async function knownCallerPhoneExists(dbLike, phone, timeoutMs) {
  return Boolean(await findKnownCallerCustomer(dbLike, phone, ['id'], timeoutMs));
}

async function findVoiceKnownCallerCustomer(dbLike, phone, columns = ['id', 'first_name', 'last_name'], timeoutMs) {
  const rows = await voiceKnownCallerCustomers(dbLike, phone, columns, 1, timeoutMs);
  return rows[0] || null;
}

async function findOnlyVoiceKnownCallerCustomer(dbLike, phone, columns = ['id']) {
  const rows = await voiceKnownCallerCustomers(dbLike, phone, columns, 2);
  return rows.length === 1 ? rows[0] : null;
}

async function voiceKnownCallerPhoneExists(dbLike, phone, timeoutMs) {
  return Boolean(await findVoiceKnownCallerCustomer(dbLike, phone, ['id'], timeoutMs));
}

module.exports = {
  KNOWN_CALLER_PHONE_COLS,
  canonPhoneExprSql,
  customerPhoneLookupKey,
  voiceKnownCallerPhoneClause,
  knownCallerCustomers,
  findKnownCallerCustomer,
  findOnlyKnownCallerCustomer,
  knownCallerPhoneExists,
  findVoiceKnownCallerCustomer,
  findOnlyVoiceKnownCallerCustomer,
  voiceKnownCallerPhoneExists,
};
