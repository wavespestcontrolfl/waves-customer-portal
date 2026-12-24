// The text a notification can send. Most rows: the server writes it (POST /notifications/:id/text-draft) and it goes out
// through the Communications send. An estimate that was never sent (`text: 'estimate'`) uses its own preview and send.
import { adminFetch } from './adminFetch';
import { parsedMetadata } from './adminAlertRow';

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
    path: `/admin/estimates/${encodeURIComponent(estimateId)}/send`,
    request: (text) => ({
      sendMethod: 'sms', expectedEditVersion: preview.editVersion, messageVersion: preview.messageVersion, idempotencyKey: crypto.randomUUID(),
      ...(text === preview.messages.sms.trim() ? {} : { customSmsText: text }),
    }),
  };
}

export async function loadBellText(n) {
  if (n.text === 'estimate') return loadEstimateText(parsedMetadata(n)?.estimateId);
  const draft = await call(`/admin/notifications/${encodeURIComponent(n.id)}/text-draft`, {});
  return {
    body: draft.body,
    sentNote: 'Text sent',
    path: '/admin/communications/sms',
    request: (text) => ({ to: draft.to, body: text, ...(draft.customerId ? { customerId: draft.customerId } : {}) }),
  };
}

export const sendBellText = (draft, text) => call(draft.path, draft.request(text));
