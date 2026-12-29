'use strict';

const { hasLabelSql, NOT_A_DRAFT_SQL } = require('./label-sql');
const { emailPlainText, stripQuotedAndSignature } = require('./email-strip');

// "No reply yet": an email we sent that asks something, with no answer after 3 days. It drops off after 14.
const WAIT_DAYS = 3;
const GIVE_UP_DAYS = 14;

// A question of ours: not one in the text we answered, in a link, or the "Questions?" of a sign-off.
function asksSomething(row) {
  return stripQuotedAndSignature(emailPlainText(row)).split('\n')
    .some((line) => /\?["')\]*]*(\s|$)/.test(line) && !/^\W*(any |have |have any |got )?questions( or concerns)?\?/i.test(line));
}

// Answered means anything later in the conversation, or a new email from someone we wrote to.
// Our own later email in it starts the wait again. Mail to ourselves carries INBOX: it came in.
// `id` asks about one email.
async function unansweredIds(db, id = null) {
  const rows = await db('emails').where(id ? { id } : {})
    .whereRaw(`emails.received_at BETWEEN now() - interval '${GIVE_UP_DAYS} days' AND now() - interval '${WAIT_DAYS} days'`)
    .whereRaw(hasLabelSql('SENT')).whereRaw(`NOT ${hasLabelSql('INBOX', 'TRASH')}`)
    .whereNull('no_reply_dismissed_at')
    // Inside the subquery a bare label_ids is the later mail's.
    .whereRaw(`NOT EXISTS (SELECT 1 FROM emails later WHERE later.gmail_thread_id = emails.gmail_thread_id
      AND later.received_at > emails.received_at AND ${NOT_A_DRAFT_SQL})`)
    .whereRaw(`NOT EXISTS (SELECT 1 FROM emails later WHERE later.received_at > emails.received_at
      AND lower(later.from_address) = ANY (regexp_split_to_array(lower(emails.to_address), '[[:space:]<>,;"()]+')))`)
    .select('id', 'body_text', 'body_html', 'snippet');
  return rows.filter(asksSomething).map((row) => row.id);
}

module.exports = { unansweredIds, asksSomething, WAIT_DAYS };
