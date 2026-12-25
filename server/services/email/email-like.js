'use strict';

/**
 * Likes on emails (owner 2026-12-23): the office's thumbs-up on a received email, sent as a Gmail reaction,
 * and the reactions people send us, shown on the email they are about instead of as emails of their own.
 *
 * The like goes to the sender alone. Gmail does not take a reaction to a mailing list, to more than 20
 * people, or from someone who was in Bcc, so those emails have no like.
 */
const { randomUUID } = require('crypto');
const logger = require('../logger');
const gmailClient = require('./gmail-client');
const { emailLikeLive } = require('../../config/feature-gates');
const { isInternalEmailRecipient } = require('../../utils/internal-email-recipients');

const LIKE = '\u{1F44D}';
const MAX_PEOPLE = 20;
const ADDRESS = /[^\s<>,;:"()]+@[^\s<>,;:"()]+/g;
const NO_REPLY = /(?:^|[._-])(?:do[-_.]?not[-_.]?reply|no[-_.]?reply)(?:$|[._-])/i;
const lower = (value) => String(value || '').trim().toLowerCase();
const labelsOf = (email) => (Array.isArray(email.label_ids) ? email.label_ids : []);

function canLike(email) {
  const from = lower(email.from_address);
  const needed = [emailLikeLive(), email.message_id, email.gmail_thread_id, from.includes('@')];
  const ruledOut = [email.reaction_emoji, email.office_like, email.list_unsubscribe, email.reply_to_invalid];
  if (!needed.every(Boolean) || ruledOut.some(Boolean)) return false;
  if (labelsOf(email).some((label) => ['SENT', 'DRAFT', 'SPAM', 'TRASH'].includes(label))) return false;
  if (isInternalEmailRecipient(from) || NO_REPLY.test(from.split('@')[0])) return false;
  // Relayed mail (a contact form, a lead marketplace): the person named in Reply-To never had this email.
  if (email.reply_to && lower(email.reply_to) !== from) return false;
  const people = new Set(lower(`${email.to_address || ''}, ${email.cc_address || ''}`).match(ADDRESS));
  return people.has(lower(gmailClient.ownAddress())) && people.size <= MAX_PEOPLE;
}

const officeLikeView = (like) => like && { by: like.by_name || null, at: like.at, status: like.status };

// A conversation as the page shows it: each reaction moves onto the email it is about. One whose email is
// not in the conversation stays as it came.
function withLikes(rows) {
  const targets = new Map(rows.filter((row) => row.message_id && !row.reaction_emoji).map((row) => [row.message_id, row]));
  const reactions = new Map();
  const shown = rows.filter((row) => {
    const target = row.reaction_emoji && targets.get(row.reaction_to);
    if (!target) return true;
    reactions.set(target, [...(reactions.get(target) || []), row]);
    return false;
  });
  return shown.map((row) => {
    const received = reactions.get(row) || [];
    // Our own like comes back with the mail sync. That copy proves an unconfirmed one was sent.
    const ours = received.find((r) => r.reaction_emoji === LIKE && labelsOf(r).includes('SENT'));
    const like = ours ? { ...row.office_like, at: row.office_like?.at || ours.received_at, status: 'sent' } : row.office_like;
    return {
      ...row,
      likeable: !like && canLike(row),
      office_like: officeLikeView(like),
      reactions: received.filter((r) => r !== ours).map((r) => ({ id: r.id, emoji: r.reaction_emoji, name: r.from_name || r.from_address, at: r.received_at })),
    };
  });
}

const reply = (subject) => (/^re:/i.test(subject || '') ? subject : `Re: ${subject || '(no subject)'}`);

// Sends the thumbs-up once. Returns { status, json } for the route.
async function likeEmail(db, id, actor = {}) {
  const email = await db('emails').where({ id }).first();
  if (!email) return { status: 404, json: { error: 'Email not found' } };
  if (email.office_like) return { status: 409, json: { error: 'This email already has a like.' } };
  if (!canLike(email)) return { status: 409, json: { error: 'This email cannot get a like.' } };

  // Claimed before the send, only where there is none: of two taps, one sends.
  const like = { status: 'sending', token: randomUUID(), by_id: actor.id || null, by_name: actor.name || null, at: new Date().toISOString() };
  const claimed = await db('emails').where({ id }).whereNull('office_like').update({ office_like: JSON.stringify(like) });
  if (!claimed) return { status: 409, json: { error: 'This email already has a like.' } };

  const settle = (next) => db('emails').where({ id }).whereRaw("office_like->>'token' = ?", [like.token])
    .update({ office_like: next && JSON.stringify(next) })
    // The thumbs-up is decided by now: a failed save must not read as a failed send.
    .catch((err) => logger.error(`[email] like not saved (${err.code || 'error'})`));
  let status = 'sent';
  try {
    await gmailClient.sendMessage(email.from_address, reply(email.subject), '', email.gmail_thread_id, email.message_id, { reaction: LIKE });
  } catch (err) {
    if (!err.providerOutcome?.outcomeUnknown) {
      logger.error('[email] Like outcome: failed');
      await settle(null);
      return { status: 502, json: { error: 'The like was not sent. Try again.' } };
    }
    logger.error('[email] Like outcome: unknown');
    status = 'unconfirmed';
  }
  await settle({ ...like, status });
  return { status: 200, json: { office_like: officeLikeView({ ...like, status }) } };
}

module.exports = { canLike, withLikes, likeEmail };
