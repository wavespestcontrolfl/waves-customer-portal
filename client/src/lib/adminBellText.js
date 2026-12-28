// The text a notification can send. Most rows: the server writes it (POST /notifications/:id/text-draft) and it goes out
// through the Communications send. An estimate that was never sent (`text: 'estimate'`) uses its own preview and send.
import { adminFetch } from './adminFetch';
import { isAcceptedSms } from '../utils/sms-delivery';
import { parsedMetadata } from './adminAlertRow';
import { registerReloadHold } from './reloadHolds';

// A text being written in a row: a refresh of the list, or of an out-of-date tab, waits for it.
let writing = 0;
export const isBellTextOpen = () => writing > 0;
export function holdBellText() {
  writing += 1;
  return () => { writing -= 1; };
}
registerReloadHold('notification text', isBellTextOpen);

const OPEN_IT = 'Open the estimate to send this one.';

// Throws in words the row can show. `nothingSent`: the server answered and no text left.
async function call(path, body) {
  const response = await adminFetch(path, body === undefined ? {} : { method: 'POST', body });
  const json = await response.json().catch(() => null);
  if (response.ok && json) return json;
  const failure = new Error(json?.error || 'That did not work. Try again.');
  const uncertain = json?.code === 'SEND_OUTCOME_UNCERTAIN' || Object.values(json?.channels || {}).some((channel) => channel?.uncertain);
  failure.nothingSent = json?.deliveryOutcome ? json.deliveryOutcome === 'not_sent' : !uncertain && response.status < 500 && !response.ok;
  throw failure;
}

// Anything the estimate's own send screen would ask first is answered there, not here.
const needsItsPage = (preview) => Boolean(preview.blockReason || preview.uncertainAttempt || preview.groupVersions || preview.satellitePalmCount != null || !preview.messages?.sms);

async function loadEstimateText(estimateId) {
  const preview = await call(`/admin/estimates/${encodeURIComponent(estimateId)}/send-preview`);
  if (needsItsPage(preview) || preview.smsBlockReason) throw new Error(preview.blockReason || preview.smsBlockReason || OPEN_IT);
  return {
    body: preview.messages.sms,
    sentNote: 'Estimate sent',
    wordsOnly: true,
    path: `/admin/estimates/${encodeURIComponent(estimateId)}/send`,
    request: (text) => ({
      sendMethod: 'sms', expectedEditVersion: preview.editVersion, messageVersion: preview.messageVersion, idempotencyKey: crypto.randomUUID(),
      ...(text === preview.messages.sms.trim() ? {} : { customSmsText: text }),
    }),
  };
}

// Words the server wrote ({ to, customerId, body }), to go out through the Communications send.
export function communicationsText(draft) {
  return {
    body: draft.body,
    sentNote: 'Text sent',
    to: draft.to,
    customerId: draft.customerId || null,
    path: '/admin/communications/sms',
    accepted: isAcceptedSms,
    request: (text, extras) => ({ ...extras, to: draft.to, body: text, ...(draft.customerId ? { customerId: draft.customerId } : {}), ...(draft.fromNumber ? { fromNumber: draft.fromNumber } : {}) }),
  };
}

export async function loadBellText(n) {
  if (n.text === 'estimate') return loadEstimateText(parsedMetadata(n)?.estimateId);
  return communicationsText(await call(`/admin/notifications/${encodeURIComponent(n.id)}/text-draft`, {}));
}

// extras: photos and what the text's Quick Links must say, for the Communications send.
export async function sendBellText(draft, text, extras) {
  const result = await call(draft.path, draft.request(text, extras));
  if (!draft.accepted || draft.accepted(result)) return result;
  // The server can answer 200 for a text it held back (texting switched off).
  const failure = new Error(result.reason || result.error || 'The text was not sent.');
  failure.nothingSent = result.deliveryOutcome === 'not_sent';
  throw failure;
}
