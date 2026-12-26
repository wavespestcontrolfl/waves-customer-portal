'use strict';

/**
 * Gmail's emoji reaction (developers.google.com/workspace/gmail/reactions/format): an ordinary reply that also
 * carries a small JSON part. Gmail shows the emoji on the email named by In-Reply-To; an app that does not
 * know the part shows the text or HTML part as a normal email.
 */
const { randomUUID } = require('crypto');

const REACTION_TYPE = 'text/vnd.google.email-reaction+json';
const ONE_EMOJI = /^\p{RGI_Emoji}$/v;
const isEmoji = (value) => typeof value === 'string' && ONE_EMOJI.test(value);

// The MIME headers and body of a reaction. Gmail asks for the reaction between the text and the HTML.
function reactionContent(emoji) {
  if (!isEmoji(emoji)) throw new Error('A reaction is one emoji');
  const boundary = `reaction_${randomUUID()}`;
  const part = (type, text) => [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', Buffer.from(text).toString('base64')];
  return {
    contentType: `multipart/alternative; boundary="${boundary}"`,
    body: [...part('text/plain', emoji), ...part(REACTION_TYPE, JSON.stringify({ version: 1, emoji })), ...part('text/html', `<p>${emoji}</p>`), `--${boundary}--`, ''].join('\r\n'),
  };
}

// The emoji a Gmail API payload reacts with, or null when it is an ordinary email.
function readReaction(payload) {
  if (!payload) return null;
  const attached = (payload.headers || []).some((h) => /^content-disposition$/i.test(h.name) && /^\s*attachment/i.test(h.value));
  if (String(payload.mimeType).toLowerCase() === REACTION_TYPE && !attached && payload.body?.data) {
    try {
      const { version, emoji } = JSON.parse(Buffer.from(payload.body.data, 'base64url').toString('utf8'));
      return version === 1 && isEmoji(emoji) ? emoji : null;
    } catch { return null; }
  }
  // An attached email's own reaction is not this email's.
  if (!/^multipart\//i.test(payload.mimeType || '')) return null;
  for (const part of payload.parts || []) {
    const emoji = readReaction(part);
    if (emoji) return emoji;
  }
  return null;
}

// What the mail sync saves for a reaction: the emoji, and the Message-ID of the email it is about.
function reactionColumns(payload, inReplyTo) {
  const emoji = inReplyTo && readReaction(payload);
  return emoji ? { reaction_emoji: emoji, reaction_to: inReplyTo.trim() } : null;
}

module.exports = { reactionContent, readReaction, reactionColumns };
