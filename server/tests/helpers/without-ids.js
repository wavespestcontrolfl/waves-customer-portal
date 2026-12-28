/**
 * A value as text, with its record ids set aside.
 *
 * Ids are random, so any four digits can turn up in one by chance. A test that a gate code, a PIN or a phone
 * number never appears must not read them, or it fails now and then with nothing leaked. The same goes for the
 * 32-letter version stamps on visit details. Only a whole UUID or stamp is removed. Everything else stays in the text.
 */
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{32}\b/gi;

module.exports = {
  withoutIds: (value) => (typeof value === 'string' ? value : JSON.stringify(value)).replace(ID, '<id>'),
};
