/**
 * "Look it up" for a new product (owner 2026-12-23): EPA's own record for a name, or for the number on the bottle.
 *
 * - A lookup writes only its own row. The product, its EPA number and its label link are written by the admin's Save.
 * - The server keeps what it read, and Save takes the number and label from there, never from the browser.
 * - No price is looked up or written here. The slow half, web pages and store prices, is item-lookup-finds.js.
 */
const db = require('../models/db');
const { epaFacts, findEpaRegistrationByName } = require('./epa-product-label');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 150; // products_catalog.name
const MAX_CANDIDATES = 5;

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode, isOperational: true });
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

// The registrations worth showing for a name. A bottle sold under a distributor's own number shows none: the maker's number
// is not proof of what that bottle wears.
function registrationsFrom(found) {
  if (found.status === 'found') return [found.registration];
  if (found.status !== 'ambiguous' || found.reason === 'distributor_product' || found.registrations.length > MAX_CANDIDATES) return [];
  return found.registrations;
}

// One EPA record. A cancelled one, one with no label, or one that cannot be read stops the lookup and says which number, so
// it never shows as "not found" and never drops one of several records without a word.
async function readRecord(registration) {
  try {
    return await epaFacts(registration);
  } catch (err) {
    if (err.statusCode === 422) throw refuse(422, `EPA has no active record with a readable label for ${registration}. Check the number.`);
    throw err;
  }
}

async function searchEpa(name, registration) {
  const found = registration ? { status: 'found', registration } : await findEpaRegistrationByName(name);
  if (found.status === 'unavailable') throw refuse(502, 'EPA did not answer. Try again in a minute.');
  if (found.reason === 'record_unusable') throw refuse(422, 'EPA lists this name, but its record could not be read. Type the EPA number on the bottle.');
  const candidates = await Promise.all(registrationsFrom(found).map(readRecord));
  return { reason: candidates.length ? null : found.reason || found.status, candidates };
}

// "Fipronil 9.1% + Other 0.5%", or with commas as the form writes it, as a comparable key, whatever the order. null when any part has no plain strength.
const activeKey = (name, percent) => `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}@${Number(percent)}`;
function activesOfText(text) {
  const parts = String(text || '').split(/ \+ |, /).map((part) => /^([^%]*[^%\s])\s+(\d+(?:\.\d+)?)%$/.exec(part.trim()));
  return parts.every(Boolean) ? parts.map(([, name, percent]) => activeKey(name, percent)).sort().join('+') : null;
}
function activesOfRecord({ ingredients, partial }) {
  if (partial || !ingredients.length || ingredients.some((row) => !row.percent)) return null;
  return ingredients.map((row) => activeKey(row.name, row.percent)).sort().join('+');
}

// What is on file for each candidate: `onFile`, products with its number (another size, or the same thing under another name),
// and `sameActive`, other products with the same active ingredients at the same strength. The second is only a hint that one
// may be a generic of the other: the uses on their labels are not compared.
async function withOnFile(candidates) {
  const rows = candidates.length ? await db('products_catalog')
    .where((q) => q.where({ active: true }).orWhereNull('active')).orderBy('name').select('name', 'epa_reg_number', 'active_ingredient') : [];
  return candidates.map((candidate) => {
    const actives = activesOfRecord(candidate);
    const same = (row) => row.epa_reg_number === candidate.registration;
    return {
      ...candidate, onFile: rows.filter(same).map((row) => row.name),
      sameActive: actives ? rows.filter((row) => !same(row) && activesOfText(row.active_ingredient) === actives).map((row) => row.name) : [],
    };
  });
}

async function startLookup({ body, adminId }) {
  const name = oneLine(body?.name);
  const registration = oneLine(body?.registration);
  if (!name || name.length > NAME_MAX) throw refuse(400, `Type the product name first, at most ${NAME_MAX} characters.`);
  if (registration && !/^[1-9]\d{0,5}-[1-9]\d{0,5}$/.test(registration)) throw refuse(400, 'Type the EPA number as two parts, like 53883-279.');
  const findings = await searchEpa(name, registration);
  const [row] = await db('item_lookups')
    .insert({ kind: 'product', name, findings: JSON.stringify(findings), asked_by: adminId || null }).returning('id');
  return { id: row.id, name, reason: findings.reason, candidates: await withOnFile(findings.candidates) };
}

// The catalog fields a Save takes from its lookup. No lookup: nothing. A lookup that failed (epaUnknown) or has no picked
// record leaves the EPA number empty, so "we did not find it" is never stored as "it has none".
async function fieldsFromLookup({ lookupId, name, epaRegNumber, epaUnknown }) {
  if (!lookupId) return epaUnknown === true ? { leaveEpaBlank: true } : {};
  const row = UUID_RE.test(String(lookupId)) && await db('item_lookups').where({ id: lookupId, kind: 'product' }).first('name', 'findings');
  if (!row || row.name !== oneLine(name)) throw refuse(409, 'The name changed since it was looked up. Look it up again.');
  if (!epaRegNumber) return { leaveEpaBlank: true };
  const picked = row.findings.candidates.find((c) => c.registration === epaRegNumber);
  if (!picked) throw refuse(409, 'That EPA number is not from this lookup. Look it up again.');
  return { epaRegNumber: picked.registration, labelUrl: picked.labelUrl };
}

module.exports = { startLookup, fieldsFromLookup };
