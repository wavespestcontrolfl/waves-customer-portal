// What a staff page shows for a request the server turned down. The server's own reason wins. "Internal server error", an
// error page from a proxy and an empty answer are not reasons: those become plain words. After a server fault a save may
// still have gone through, so only a read says to try again (NO_ANSWER in portalVersion.js has the same rule).
const NOT_A_REASON = /^\s*(internal server error\.?\s*$|<(!doctype|html))/i;

export const SAVE_FAULT = 'The server had a problem. This may have gone through, so check first.';
export const READ_FAULT = 'The server had a problem. Try again.';

export const hasReason = (text) => typeof text === 'string' && Boolean(text.trim()) && !NOT_A_REASON.test(text);

export function requestReason(text, status, method = 'GET') {
  if (hasReason(text)) return text;
  if (status >= 500) return /^(GET|HEAD)$/i.test(method) ? READ_FAULT : SAVE_FAULT;
  if (status < 400) return 'The answer could not be read.';
  return `The server turned this down and gave no reason (${status}).`;
}

/** The same text without its last period, for use inside a longer sentence. */
export const midSentence = (text) => String(text ?? '').replace(/\.\s*$/, '');

/** What did not happen, then why, as plain sentences: "The template could not load. Template not found." */
export function notDone(what, reason) {
  const why = midSentence(reason).trim();
  return why ? `${what}. ${why[0].toUpperCase()}${why.slice(1)}.` : `${what}.`;
}

/** Adds "Try again." unless the text already says what to do next. */
export function thenTryAgain(text) {
  const said = `${midSentence(text)}.`;
  return /(try again|check first)\.$/i.test(said) ? said : `${said} Try again.`;
}
