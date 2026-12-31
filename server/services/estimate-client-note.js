'use strict';

/**
 * The note to the customer, written in the estimate tool's note box and shown on the estimate page and PDF.
 * `estimate_data.inputs.clientNoteShown` marks one: notes saved without it were never shown there and stay hidden.
 * Free text a customer reads passes the shared customer-copy screen before it is saved and again before it is shown.
 */

const { customerCopyViolations } = require('./service-report/technician-report-copy');

const isClientNote = (notes, estimateData) => Boolean(notes) && estimateData?.inputs?.clientNoteShown === true;
const REASONS = { access_code: 'gate and door codes', forbidden_language: 'some of that wording' };

/** Save: the notes as they are, or a 400 that names the words to change. */
function checkedNotes(notes, estimateData) {
  const [found] = isClientNote(notes, estimateData) ? customerCopyViolations(notes) : [];
  if (!found) return notes;
  const err = new Error(`The note to the customer cannot include ${REASONS[found] || `“${found}”`}. Change the note and try again.`);
  err.statusCode = 400;
  err.status = 400;
  err.code = 'CLIENT_NOTE_WORDING';
  err.isOperational = true;
  throw err;
}

/** The estimate payload's `notes` and `customerNote`, when the page may show them. An older note stays off the payload too. */
function publicNotes(notes, estimateData) {
  const shown = isClientNote(notes, estimateData) && !customerCopyViolations(notes).length;
  return shown ? { notes, customerNote: String(notes) } : { notes: null };
}

module.exports = { checkedNotes, publicNotes };
