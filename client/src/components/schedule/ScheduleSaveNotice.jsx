import { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Button, UiSurface } from '../ui';
import { registerReloadHold } from '../../lib/reloadHolds';

let messages = [];
const listeners = new Set();
const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => messages;
// An open notice holds an automatic reload of an out-of-date tab.
registerReloadHold('schedule-notice', () => messages.length > 0);

// Lives in the admin shell so closing an appointment cannot hide its saved
// outcome. Every save event accumulates until the operator dismisses — two
// saves with identical text (two moves on one date returning the same overlap
// warning) are two outcomes, so notices are keyed by event, never deduped by
// message text (Codex #4091 P2).
let nextNoticeId = 0;
export function showScheduleSaveNotice(message) {
  nextNoticeId += 1;
  messages = [...messages, { id: nextNoticeId, message }];
  listeners.forEach((listener) => listener());
}

// A 'following' price/service scope rewrites visits the editor never showed,
// so Edit appointment and the service-line sheet both report the server's own
// count of what moved. null when the save rewrote nothing past this visit.
export function seriesScopeSaveNotice(result) {
  if (result?.priceServiceScope?.scope !== 'following') return null;
  const n = Number(result.priceServiceScope.updatedVisits) || 0;
  return `Price/service updated on this visit and ${n} other upcoming visit${n === 1 ? '' : 's'}. Future plan visits will match.`;
}

// Session boundary: logout is an SPA navigation, so this module (and its
// undismissed notices) outlives the account that produced them. The next
// operator signing in on the same tab must not inherit warnings about
// outcomes they did not perform (Codex #4091 P2). Nested admin route changes
// never call this — only the logout handlers do.
export function clearScheduleSaveNotices() {
  if (!messages.length) return;
  messages = [];
  listeners.forEach((listener) => listener());
}

// The first paragraph is the outcome ("Appointment saved."); each later one is
// a separate thing to know about it, so it reads as its own bullet.
function Notice({ message }) {
  const [outcome, ...details] = message.split('\n\n').filter(Boolean);
  return (
    <div data-schedule-notice className="whitespace-pre-line [overflow-wrap:anywhere]">
      <p className={details.length ? 'm-0 font-semibold text-[color:var(--waves-navy)]' : 'm-0'}>{outcome}</p>
      {details.length > 0 && (
        <ul className="m-0 mt-1 list-disc space-y-1 pl-5">
          {details.map((detail, index) => <li key={index}>{detail}</li>)}
        </ul>
      )}
    </div>
  );
}

// `ui-dialog` is what hands the admin theme (light and dark) to anything drawn
// outside the shell; without it this card falls back to unthemed black and white.
export default function ScheduleSaveNotice() {
  const notices = useSyncExternalStore(subscribe, snapshot);
  if (!notices.length) return null;
  return createPortal(
    <UiSurface as="aside" density="comfortable" aria-label="Schedule save notices"
      style={{ bottom: 'calc(80px + env(safe-area-inset-bottom, 0px))' }}
      className="ui-dialog fixed inset-x-4 z-[11000] md:left-auto md:w-[360px]">
      <div data-modal-panel="true" className="box-border rounded-[14px] border border-solid p-4 font-sans text-14 leading-5 shadow-lg">
        <div role="status" className="max-h-[35dvh] space-y-3 overflow-y-auto">
          {notices.map(({ id, message }) => <Notice key={id} message={message} />)}
        </div>
        <Button variant="ghost" className="mt-2 w-full" onClick={clearScheduleSaveNotices}>Dismiss</Button>
      </div>
    </UiSurface>, document.body,
  );
}
