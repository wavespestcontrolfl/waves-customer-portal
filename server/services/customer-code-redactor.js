'use strict';

/**
 * Hides a customer's access codes in free text (a pet's name, a visit-day plan) shown to a technician.
 *
 * People type a code into any note, so every place a code is filed counts, whichever home it is for and whatever its
 * state (a found, dismissed or retired code is still a code):
 *   - customers.gate_code, and the profile's four code fields for the main home and for each other home;
 *   - the access codes section (customer_access_codes), including one waiting to be linked to this customer;
 *   - the gate directory of the neighborhood of each of the customer's homes (neighborhood_access).
 * A field can hold words beside its code ("gate 1234, door 5678#"), so each run with a figure in it is a code too. A
 * word beside a code is not: "gate" must stay readable in a pet note. A read that fails throws: nothing is shown.
 */
const Scope = require('./technician-visit-scope');
const Store = require('./property-preferences-store');

const HIDDEN = '[redacted]';
const squeezed = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

async function filedCodes(conn, customerId) {
  const customer = await conn('customers').where({ id: customerId }).first('gate_code');
  const homes = await Store.readAllCustomerAccessCodeSources(conn, customerId);
  const section = await conn('customer_access_codes')
    .where({ customer_id: customerId }).orWhere({ suggested_customer_id: customerId }).select('code', 'instructions');
  const gates = await conn('neighborhood_access as gate')
    .join('customer_properties as home', 'home.neighborhood_id', 'gate.neighborhood_id')
    .where('home.customer_id', customerId).select('gate.code', 'gate.instructions');
  return [
    customer?.gate_code,
    ...homes.flatMap((home) => Scope.collectStoredAccessCodes(home)),
    ...[...section, ...gates].flatMap((row) => [row.code, row.instructions]),
  ].map((value) => String(value || '').trim()).filter(Boolean);
}

function codeForms(value) {
  const runs = (value.match(/[\p{L}\p{N}#*]+/gu) || []).filter((run) => /\p{Nd}/u.test(run));
  return [value, ...runs].flatMap((form) => [form, form.replace(/^[#*]+|[#*]+$/g, '')]).filter((form) => form.length >= 3);
}

/** A function that hides this customer's codes in a text. */
async function customerCodeRedactor(conn, customerId) {
  const forms = [...new Set((await filedCodes(conn, customerId)).flatMap(codeForms))].sort((a, b) => b.length - a.length);
  // The same code spaced or punctuated another way ("48-21", "Blue Bird" for "bluebird") cannot be cut out word by word.
  const joined = [...new Set(forms.map(squeezed))].filter((form) => form.length >= (/\p{Nd}/u.test(form) ? 4 : 6));
  return (text) => {
    if (!text) return text;
    const shown = Scope.redactFreeTextAccessCodes(text, forms);
    const plain = squeezed(shown);
    return joined.some((form) => plain.includes(form)) ? HIDDEN : shown;
  };
}

module.exports = { customerCodeRedactor };
