'use strict';

/**
 * Hides a customer's access codes in free text (a pet's name, a visit-day plan) shown to a technician.
 *
 * People type a code into any note, so every place a code is filed counts, whichever home it is for and whatever its
 * state (a found, dismissed or retired code is still a code):
 *   - customers.gate_code, and the profile's four code fields for the main home and for each other home;
 *   - the access codes section (customer_access_codes), including one waiting to be linked to this customer;
 *   - the gate directory of the neighborhood of each of the customer's homes (neighborhood_access), and the visitor pass
 *     links its other customers share there.
 * A field can hold words beside its code ("gate 1234, door 5678#"), so each run with a figure in it is a code too. A
 * word beside a code is not: "gate" must stay readable in a pet note, and so must plain directions. A read that fails throws: nothing is shown.
 */
const Scope = require('./technician-visit-scope');
const Store = require('./property-preferences-store');

const HIDDEN = '[redacted]';
const HOME_CODE_FIELDS = ['neighborhood_gate_code', 'property_gate_code', 'garage_code', 'lockbox_code'];
const squeezed = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

const hasFigure = (form) => /\p{Nd}/u.test(form);
const wordsWithFigure = (value) => value.split(/\s+/).filter(hasFigure);
// Figures with only marks or spaces between them: "12-34", "1 2 3 4".
const spacedFigures = (value) => value.match(/\p{Nd}(?:[^\p{L}\p{N}\n]{0,3}\p{Nd})+/gu) || [];
// A visitor pass is a link, filed as directions; it counts with or without its "https://".
const linksIn = (value) => [...value.matchAll(/https?:\/\/(?:www\.)?([^\s<>"']+)/giu)].map(([, link]) => link);
// A short figure is a code when it is keyed in: "press 7", "code is 12", "7#".
const keyedFigures = (value) => [
  ...[...value.matchAll(/\b(?:code|pin|press|enter|dial|punch|push|key|use)\s+(?:in\s+|is\s+)?([#*]?\p{Nd}+[#*]?)/giu)].map(([, figure]) => figure),
  ...(value.match(/[#*]\p{Nd}+|\p{Nd}+[#*]/gu) || []),
];
// Directions are sentences ("Use side gate, press 12-34"): their figures and links are codes, and so are the directions
// as a whole, because a pass phrase ("Blue Heron") is filed that way. No other word of them is.
const directionCodes = (value) => [value, ...linksIn(value), ...keyedFigures(value),
  ...[...wordsWithFigure(value), ...spacedFigures(value)].filter((part) => squeezed(part).length >= 3)];

async function filedCodes(conn, customerId) {
  const customer = await conn('customers').where({ id: customerId }).first('gate_code');
  const homes = await Store.readAllCustomerAccessCodeSources(conn, customerId);
  const section = await conn('customer_access_codes')
    .where({ customer_id: customerId }).orWhere({ suggested_customer_id: customerId }).select('code', 'instructions');
  const gates = await conn('neighborhood_access as gate')
    .join('customer_properties as home', 'home.neighborhood_id', 'gate.neighborhood_id')
    .where('home.customer_id', customerId).select('gate.code', 'gate.instructions');
  const passes = await conn('customer_access_codes as pass')
    .join('customer_properties as theirs', 'theirs.id', 'pass.property_id')
    .join('customer_properties as home', 'home.neighborhood_id', 'theirs.neighborhood_id')
    .where({ 'home.customer_id': customerId, 'pass.kind': 'pass' }).select('pass.instructions');
  return [
    customer?.gate_code,
    ...homes.flatMap((home) => HOME_CODE_FIELDS.map((field) => home?.[field])),
    ...[...section, ...gates].flatMap((row) => [row.code, ...directionCodes(String(row.instructions || ''))]),
    ...passes.flatMap((row) => linksIn(String(row.instructions || ''))),
  ].map((value) => String(value || '').trim()).filter(Boolean);
}

// As written: the whole field, and each run in it with a figure.
const writtenForms = (value) => [value, ...(value.match(/[\p{L}\p{N}#*]+/gu) || []).filter(hasFigure)]
  .flatMap((form) => [form, form.replace(/^[#*]+|[#*]+$/g, '')]).filter((form) => form.length >= 3);
// Letters and figures only, for a code spaced or punctuated on either side ("12-34", "1 2 3 4", "A-12", "Blue Bird"):
// the whole field, each word of it with a figure, and each group of figures with only marks or spaces between them.
const joinedForms = (value) => [value, ...wordsWithFigure(value), ...spacedFigures(value)]
  .map(squeezed).filter((form) => form.length >= (hasFigure(form) ? 3 : 6));

// A field that is only a one or two character code ("7", "#7", "B2") is hidden as a word of its own, never inside one.
const shortForms = (value) => [value, value.replace(/^[#*]+|[#*]+$/g, '')].filter((form) => form.length < 3 && squeezed(form));
const wordPattern = (forms) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${forms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}])`, 'giu');

/** A function that hides this customer's codes in a text. */
async function customerCodeRedactor(conn, customerId) {
  const filed = await filedCodes(conn, customerId);
  const written = [...new Set(filed.flatMap(writtenForms))].sort((a, b) => b.length - a.length);
  const joined = [...new Set(filed.flatMap(joinedForms))];
  const short = filed.flatMap(shortForms);
  const cutShort = (text) => (short.length ? text.replace(wordPattern(short), HIDDEN) : text);
  return (text) => {
    if (!text) return text;
    const shown = cutShort(Scope.redactFreeTextAccessCodes(text, written));
    // Written another way than on file, it cannot be cut out word by word: the whole text is hidden.
    const plain = squeezed(shown);
    return joined.some((form) => plain.includes(form)) ? HIDDEN : shown;
  };
}

module.exports = { customerCodeRedactor };
