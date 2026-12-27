/**
 * procurement/siteone-saved-card.js — the card SiteOne orders are paid with (owner 2026-12-26: "i think we use saved card").
 *
 * SITEONE_SAVED_CARD is the exact text of one card already saved on the robot's SiteOne login ("Spark-4321"): a name that
 * ends in the card's last four digits, never a card number. Unset or blank = Pay at Branch. The robot only picks that card
 * from the store's own list (adapters/siteone-cdp.js); it never types card data and never adds a card.
 */
const savedCard = (env) => String(env.SITEONE_SAVED_CARD || '').replace(/\s+/g, ' ').trim() || null;

/** The last four digits a card's name ends in, or null: no digits, or more than those four (a pasted card number). */
function lastFour(card) {
  const [, digits] = /^\D*(?:\d{1,3}\D+)*(\d{4})$/.exec(card) || [];
  return digits && card.replace(/\D/g, '').length < 8 ? digits : null;
}

/** The store's payment line names this card and no other: its last four are the only long number on it, expiry dates aside. */
function namesCard(text, card) {
  const numbers = String(text).replace(/\b\d{1,2}\s*\/\s*\d{2,4}\b/g, ' ').match(/\d{4,}/g) || [];
  return numbers.length > 0 && numbers.every((number) => number === lastFour(card)) && !/pay at branch/i.test(text);
}

module.exports = { savedCard, lastFour, namesCard };
