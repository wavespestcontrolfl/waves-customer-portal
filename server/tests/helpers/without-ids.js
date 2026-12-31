/**
 * A value as text, with everything the machine made up set aside: record ids, hashes, version stamps and exact times.
 *
 * Those are random, or change every run, so any digits can turn up in one by chance. A test that a gate code, a PIN or
 * a phone number never appears must not read them, or it fails now and then with nothing leaked. Only a whole one is
 * removed: a UUID, a hash (32, 40 or 64 hex digits), a time to the millisecond, or an alert's `dedupeVersion` when it is
 * a clock time (13 digits). Everything else stays in the text.
 */
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})\b|\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z|(?<="dedupeVersion":")\d{13}(?=")/gi;

module.exports = {
  withoutIds: (value) => (typeof value === 'string' ? value : JSON.stringify(value)).replace(ID, '<id>'),
};
