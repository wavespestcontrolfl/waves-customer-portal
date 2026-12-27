// Vendor login credentials — encryption at rest.
//
// vendors.login_password_encrypted is named "encrypted" but the admin save route used to
// store it in PLAINTEXT. This module fixes that: passwords are stored PGP-armored
// (pgcrypto pgp_sym_encrypt -> armor, so the value still fits the existing TEXT column)
// and decrypted only at the point of use (a vendor login adapter). Mirrors the
// data-hygiene vault's pgp_sym pattern.
//
// Key: VENDOR_CREDENTIAL_KEY, falling back to DATA_HYGIENE_VAULT_KEY (already set in prod,
// so this works out of the box). With NO key set, writes FAIL CLOSED (a password is never
// stored in the clear) and reads return a null password.

const db = require('../models/db');

// Candidate keys, PRIMARY first. Writes use the primary; reads try ALL of them, so a
// credential encrypted under the fallback (DATA_HYGIENE_VAULT_KEY, the out-of-the-box path)
// still decrypts after a dedicated VENDOR_CREDENTIAL_KEY is later promoted — without forcing
// a re-encryption migration or stranding the saved passwords.
function vendorCredentialKeys() {
  return [...new Set([process.env.VENDOR_CREDENTIAL_KEY, process.env.DATA_HYGIENE_VAULT_KEY].filter(Boolean))];
}

function vendorCredentialKey() {
  return vendorCredentialKeys()[0] || null;
}

// Pure decision for how a PUT should treat an incoming loginPassword field. Kept separate
// from the DB so it's unit-testable:
//   'skip'    — field absent OR blank STRING: leave the stored value UNCHANGED. Critical: the
//               admin vendor form initializes loginPassword to '' and submits the whole form
//               on every save, so a blank field means "didn't retype it", NOT "erase it" —
//               else editing the username/URL would silently wipe the saved password.
//   'clear'   — caller explicitly asked to remove it: clearRequested flag OR an explicit null
//               loginPassword (a deliberate API value the form never sends): set column NULL
//   'encrypt' — non-empty + a key available: caller stores armor(pgp_sym_encrypt(...))
//   'reject'  — non-empty but NO key: refuse rather than store plaintext (fail closed)
function passwordWriteAction(loginPassword, hasKey, clearRequested) {
  if (clearRequested === true || loginPassword === null) return 'clear';
  if (loginPassword === undefined || String(loginPassword) === '') return 'skip';
  return hasKey ? 'encrypt' : 'reject';
}

// A Knex raw expression that encrypts `plaintext` for storage in login_password_encrypted.
// Throws if no key (callers should pre-check with passwordWriteAction to return a clean 4xx).
function encryptedPasswordRaw(conn, plaintext) {
  const key = vendorCredentialKey();
  if (!key) throw new Error('vendor credential key missing');
  return conn.raw('armor(pgp_sym_encrypt(?, ?))', [String(plaintext), key]);
}

// A decrypt failure that is the DATABASE's problem, not the key's: connection
// (08), resource (53), operator/shutdown (57), rollback/deadlock (40), bad
// transaction state (25), system/internal (58, XX), or a driver error with no
// SQLSTATE at all (ECONNRESET, "Connection terminated"). A wrong key or an
// unarmored legacy value is pgcrypto's 39000 / 22xxx — data, not infra.
function isInfrastructureError(e) {
  const code = e && e.code != null ? String(e.code) : '';
  return !code || /^(08|53|57|40|25|58|XX)/.test(code) || /^E[A-Z]+$/.test(code);
}

// Read a vendor's login credentials with the password DECRYPTED (for a login adapter).
// Returns null if the vendor doesn't exist; password is null when there's none stored, no
// key is configured, or the stored value can't be decrypted (legacy plaintext / wrong key);
// hasPassword tells those apart: true when something is stored, readable or not.
// A decrypt attempt that fails for an INFRASTRUCTURE reason (isInfrastructureError) is
// rethrown — the caller must not read a DB hiccup as "no password stored" (Codex #3853 r6 P1).
async function getVendorLoginCredentials(conn, vendorId) {
  const row = await conn('vendors').where({ id: vendorId })
    .first('login_username', 'login_email', 'account_number', 'login_url', 'login_password_encrypted');
  if (!row) return null;
  let password = null;
  if (row.login_password_encrypted) {
    // Try each candidate key (primary first) so credentials encrypted under the fallback
    // key still decrypt after a dedicated key is promoted. A wrong key / unarmored legacy
    // value throws — caught, try the next; the raw value is never exposed.
    for (const key of vendorCredentialKeys()) {
      try {
        const r = await conn.raw('SELECT pgp_sym_decrypt(dearmor(?), ?) AS pw', [row.login_password_encrypted, key]);
        const pw = r && r.rows && r.rows[0] && r.rows[0].pw;
        if (pw) { password = pw; break; }
      } catch (e) {
        // Wrong key / not armored — try the next candidate. An infrastructure
        // failure is rethrown SANITIZED: Knex embeds the query's bindings in
        // its error message — this ciphertext and the key itself — and the
        // dispatcher logs the message it receives (pre-push hook P0). Only the
        // classification survives; never the message or the cause.
        if (!isInfrastructureError(e)) continue;
        const err = new Error(`vendor credential decrypt failed: database error${e && e.code != null ? ` ${String(e.code)}` : ''}`);
        err.code = e && e.code != null ? String(e.code) : undefined;
        err.infrastructure = true;
        throw err;
      }
    }
  }
  return {
    username: row.login_username || null,
    email: row.login_email || null,
    accountNumber: row.account_number || null,
    loginUrl: row.login_url || null,
    hasPassword: !!row.login_password_encrypted,
    password,
  };
}

module.exports = {
  isInfrastructureError,
  vendorCredentialKey,
  vendorCredentialKeys,
  passwordWriteAction,
  encryptedPasswordRaw,
  getVendorLoginCredentials,
  _db: db,
};
