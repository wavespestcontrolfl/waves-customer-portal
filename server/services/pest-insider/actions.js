/**
 * Waves Insider actions (owner 2026-12-17 "yes 1"): the Two-Minute Property
 * Check, the one offer that matches the lead's topic, the photo reply and the
 * neighbor share link.
 *
 * Every word is reviewed copy from server/data/pest-insider-actions-v1.json or
 * a constant here. The links hold no reader data, so the shared body and the
 * public archive can carry them: a reply opens an email to the Waves inbox, an
 * offer may go to the public quote page, and the share link opens an email
 * with no address that holds only the public post URL (never this email, whose
 * unsubscribe link is the reader's own).
 */
'use strict';

const data = require('../../data/pest-insider-actions-v1.json');
const { FACTS, SERVICES } = require('./facts');
const { SITE } = require('./posts');

const REPLY_ADDRESS = 'contact@wavespestcontrol.com';
const CHECK_KEYS = ['look', 'normal', 'unsure', 'call'];
const OFFER_KEYS = ['title', 'text', 'button', 'goes_to'];
const QUOTE_URL = `${SITE}/quote/`;

function readCopy(map, keys, knows, what) {
  const out = {};
  for (const [id, entry] of Object.entries(map || {})) {
    if (!knows(id)) throw new Error(`pest-insider actions: ${what} ${id} is not known`);
    const extra = Object.keys(entry).filter((key) => !keys.includes(key));
    const bad = keys.find((key) => typeof entry[key] !== 'string' || !entry[key].trim() || /[\r\n<>{}]/.test(entry[key]));
    if (bad || extra.length) throw new Error(`pest-insider actions: ${what} ${id} needs exactly ${keys.join(', ')}, each one line of plain text`);
    out[id] = Object.freeze({ ...entry });
  }
  return Object.freeze(out);
}

function validateActions(raw) {
  const offers = readCopy(raw?.offers, OFFER_KEYS, (id) => SERVICES.has(id), 'offer');
  const lost = Object.keys(offers).find((id) => !['reply', 'quote'].includes(offers[id].goes_to));
  if (lost) throw new Error(`pest-insider actions: offer ${lost} goes_to must be reply or quote`);
  const mainIds = new Set(FACTS.filter((f) => !f.reserve).map((f) => f.id));
  return Object.freeze({
    checks: readCopy(raw?.checks, CHECK_KEYS, (id) => mainIds.has(id), 'check'),
    offers,
  });
}

const ACTIONS = validateActions(data);
const own = (map, key) => (typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null);

const checkFor = (factId) => own(ACTIONS.checks, factId);
const offerFor = (service) => own(ACTIONS.offers, service);

const mailto = (address, fields) => `mailto:${address}?${Object.entries(fields).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;

/** Opens a reply to the Waves inbox with only a subject. */
const replyHref = (subject) => mailto(REPLY_ADDRESS, { subject });
const offerHref = (offer) => (offer.goes_to === 'quote' ? QUOTE_URL : replyHref(offer.button));
/** Opens an empty email that shares the public post and nothing about the reader. */
const shareHref = (title, postUrl) => mailto('', { subject: title, body: `I thought you might like this from Waves Pest Control:\n${postUrl}` });

module.exports = { ACTIONS, REPLY_ADDRESS, checkFor, offerFor, offerHref, replyHref, shareHref, validateActions };
