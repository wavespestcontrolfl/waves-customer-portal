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
  return `The server turned this down and gave no reason (${status}).`;
}
