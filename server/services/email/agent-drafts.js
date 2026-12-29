/**
 * The reply drafts the email agent saves in Gmail by itself (email-actions.draftReplyForEmail), after they are made:
 * which emails show "Draft ready", the draft's text for the reply box, and the nightly clear-out of old ones.
 *
 * emails.draft_gmail_id holds the Gmail draft id, or a word for a draft that is pending, was sent or was never saved.
 * A draft that is over ends as 'draft_gone' (sent or discarded in Gmail), 'draft_removed' (deleted here) or
 * 'draft_kept' (old, but a person edited it, so it stays in Gmail).
 */
const db = require('../../models/db');
const logger = require('../logger');
const gmailClient = require('./gmail-client');
const { hasLabelSql } = require('./label-sql');
const { htmlToPlainText } = require('../../utils/html-to-plain-text');

const KEEP_DAYS = 30;
const IN_GMAIL_SQL = "emails.draft_gmail_id !~ '^(pending|reconciled_|refused_|auto_sent:|draft_)'";
// We wrote back to this sender after their email. A forward to a colleague is no answer.
const ANSWERED_SQL = `EXISTS (SELECT 1 FROM emails AS sent WHERE sent.gmail_thread_id = emails.gmail_thread_id
  AND sent.received_at > emails.received_at AND ${hasLabelSql('SENT').replace('label_ids', 'sent.label_ids')}
  AND ARRAY[NULLIF(lower(emails.from_address), ''), NULLIF(lower(emails.reply_to), '')] && regexp_split_to_array(lower(concat_ws(' ', sent.to_address, sent.cc_address, sent.bcc_address)), '[\\s<>,;"()]+'))`;
const OLD_SQL = `emails.draft_claimed_at < now() - interval '${KEEP_DAYS} days'`;
const QUEUED_SQL = "EXISTS (SELECT 1 FROM scheduled_emails AS queued WHERE queued.reply_email_id = emails.id AND queued.status IN ('scheduled', 'sending'))";
const DRAFT_READY_SQL = `COALESCE(${IN_GMAIL_SQL} AND NOT ${OLD_SQL} AND NOT ${ANSWERED_SQL} AND NOT ${QUEUED_SQL}, false)`;

// The draft as Gmail has it now, or null once it was sent or discarded.
async function liveDraft(draftId) {
  try {
    const draft = await gmailClient.getDraft(draftId);
    return draft.label_ids.includes('DRAFT') && !draft.label_ids.includes('TRASH') ? draft : null;
  } catch (err) {
    if (err.code === 404 || err.response?.status === 404) return null;
    throw err;
  }
}

// The reply box gets the words alone, with a blank line between paragraphs: the signature goes on when the reply is sent.
const SIGNATURE_ON_RE = /<div[^>]*class="[^"]*gmail_(?:signature|quote)[\s\S]*$/i;

// The waiting draft's text, with any edit made in Gmail, and the names of files a person added there, which stay there.
// No text when there is no draft, or Gmail cannot be read.
async function readyDraft(emailId) {
  try {
    const row = await db('emails').where({ id: emailId }).whereRaw(DRAFT_READY_SQL).first('draft_gmail_id', 'draft_office_note');
    const draft = row && await liveDraft(row.draft_gmail_id);
    if (!draft) return { text: '', files: [], note: '' };
    const text = (draft.body_html ? htmlToPlainText(draft.body_html.replace(SIGNATURE_ON_RE, '').replace(/<\/p>/gi, '<br><br></p>')) : draft.body_text).trim();
    return { text, files: draft.attachments.map((file) => file.filename), note: row.draft_office_note || '' };
  } catch (err) {
    logger.warn(`[agent-drafts] waiting draft not read (email ${emailId}): ${err.message}`);
    return { text: '', files: [], note: '' };
  }
}

// A draft from before its message id was stored is untouched when it is still the single HTML part we wrote (Gmail
// saves an edit with a plain-text part too) and is as old as the claim it was made under.
function untouched(row, draft) {
  if (row.draft_message_id) return draft.gmail_id === row.draft_message_id;
  return draft.mime_type === 'text/html' && draft.received_at - new Date(row.draft_claimed_at) < 10 * 60 * 1000;
}

// The state an agent draft moves to tonight, or null while it still waits.
async function sweepDraft(row) {
  const draft = await liveDraft(row.draft_gmail_id);
  if (!draft) return 'draft_gone';
  if (!row.finished) return null;
  if (!untouched(row, draft)) return 'draft_kept';
  await gmailClient.deleteDraft(row.draft_gmail_id);
  return 'draft_removed';
}

// Nightly: a draft sent or discarded in Gmail stops showing as ready. With GATE_EMAIL_DRAFT_CLEANUP on, one whose
// email was answered, or that waited 30 days, is also deleted from Gmail if nobody edited it.
async function sweepAgentDrafts() {
  const mayDelete = require('../../config/feature-gates').emailDraftCleanupLive();
  const rows = await db('emails').whereRaw(mayDelete ? IN_GMAIL_SQL : DRAFT_READY_SQL).orderBy('draft_claimed_at')
    .select('id', 'draft_gmail_id', 'draft_message_id', 'draft_claimed_at', db.raw(`COALESCE(${ANSWERED_SQL} OR ${OLD_SQL}, false) AS finished`));
  const counts = { draft_gone: 0, draft_removed: 0, draft_kept: 0, failed: 0 };
  for (const row of rows) {
    try {
      const state = await sweepDraft(row);
      if (!state) continue;
      await db('emails').where({ id: row.id, draft_gmail_id: row.draft_gmail_id }).update({ draft_gmail_id: state, updated_at: new Date() });
      counts[state] += 1;
    } catch (err) {
      counts.failed += 1;
      logger.warn(`[agent-drafts] draft not checked (email ${row.id}): ${err.message}`);
    }
  }
  logger.info(`[agent-drafts] nightly: ${counts.draft_removed} deleted, ${counts.draft_kept} edited and kept, ${counts.draft_gone} no longer in Gmail`);
  if (counts.failed) throw new Error(`${counts.failed} draft(s) not checked`);
  return counts;
}

module.exports = { DRAFT_READY_SQL, readyDraft, sweepAgentDrafts };
