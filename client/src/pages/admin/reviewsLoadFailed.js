import { midSentence } from "../../lib/requestReason";

// What a browser says when it got no answer, and our own words for a server fault: neither tells staff anything.
const NO_REASON = /^(failed to fetch|load failed|networkerror|server error$|the (server had|answer could))/i;

/** One line for a part of the Reviews page that did not load. A reason the server gave is kept. */
export function loadFailed(what, reason) {
  const said = midSentence(reason).trim();
  return !said || NO_REASON.test(said) ? `${what} could not be loaded.` : `${what} could not be loaded: ${said}.`;
}
