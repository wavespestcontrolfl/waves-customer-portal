const db = require('../../models/db');
const { encodeEmailBody } = require('./send-message');
const { MAX_BYTES, totalSize } = require('./email-files');

const refuse = (operatorMessage) => Object.assign(new Error(operatorMessage), { operatorMessage });

// The original goes inside our own message, so the tags of its page go; its styles stay.
const pageTags = /<!doctype[^>]*>|<title\b[\s\S]*?<\/title>|<\/?(?:html|head|body)\b[^>]*>/gi;

function quotedOriginal(email) {
  const sent = new Date(email.received_at).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'full', timeStyle: 'short' });
  const from = email.from_name ? `${email.from_name} <${email.from_address}>` : email.from_address;
  // Never the Bcc: the people on it were hidden from everyone else.
  const lines = [['From', from], ['Date', sent], ['Subject', email.subject], ['To', email.to_address], ['Cc', email.cc_address]]
    .filter(([, value]) => value).map(([label, value]) => `${label}: ${encodeEmailBody(value)}`);
  return `<div><br></div><div class="gmail_quote">---------- Forwarded message ---------<br>${lines.join('<br>')}<br><br>`
    + `${email.body_html ? email.body_html.replace(pageTags, '') : encodeEmailBody(email.body_text)}</div>`;
}

// What a forward adds to a send: the original message under ours, and every file it carried.
// Undefined when the send forwards nothing. It throws rather than forward an incomplete original.
// `added` is what staff attached beside it: both share one size limit.
async function loadForward(emailId, gmail, { conn = db, added } = {}) {
  if (!emailId) return undefined;
  const email = await conn('emails').where({ id: emailId }).first();
  if (!email) throw refuse('The email you are forwarding is no longer here. Nothing was sent.');
  let files;
  try {
    files = await gmail.listMessageFiles(email.gmail_id);
  } catch (err) {
    throw refuse('Gmail could not open the email you are forwarding. Nothing was sent. Try again.');
  }
  if (totalSize(files) + totalSize(added) > MAX_BYTES) throw refuse('The attachments are too large to forward (18 MB at most). Nothing was sent.');
  const attachments = [];
  try {
    for (const { load, size, ...file } of files) attachments.push({ ...file, content: await load() });
  } catch (err) {
    throw refuse('Gmail could not open an attachment on this email. Nothing was sent. Try again.');
  }
  return { html: quotedOriginal(email), attachments };
}

module.exports = { loadForward };
