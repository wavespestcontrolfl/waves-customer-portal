const { emailSearchWords } = require('../services/email/email-search-words');

const read = (typed) => {
  const { fields, sent, since, until, text, hasFile } = emailSearchWords(typed, '2026-12-29');
  return { ...fields, ...(sent && { sent }), ...(since && { since }), ...(until && { until }), ...(hasFile && { hasFile }), ...(text && { text }) };
};
const LAST_WEEK = { since: '2026-12-21', until: '2026-12-27' };

test.each([
  ['emails from richard last week', { from: 'richard', ...LAST_WEEK }],
  ['from last week', LAST_WEEK],
  ['subject:"last week"', { subject: 'last week' }],
  ['subject:december', { subject: 'december' }],
  ['subject:december last week', { subject: 'december', ...LAST_WEEK }],
  ['from november@example.com', { from: 'november@example.com' }],
  ['subject:"hello from:pat"', { subject: 'hello from:pat' }],
  ['subject:"notes cc sam" from:pat', { subject: 'notes cc sam', from: 'pat' }],
  ['"unread mail from pat with attachment here"', { text: '"unread mail from pat with attachment here"' }],
  ['from:pat subject:gate', { from: 'pat', subject: 'gate' }],
  ['from "may smith"', { from: 'may smith' }],
  ['sent to pat', { to: 'pat', sent: true }],
  ['emails sent to pat', { to: 'pat', sent: true }],
  ['emails to pat', { to: 'pat' }],
  ['from me yesterday', { sent: true, since: '2026-12-28', until: '2026-12-28' }],
  ['invoices with an attachment cc sam', { cc: 'sam', hasFile: true, text: 'invoices' }],
  ['welcome to waves', { text: 'welcome to waves' }],
  ['message board', { text: 'message board' }],
])('%s', (typed, found) => { expect(read(typed)).toEqual(found); });
