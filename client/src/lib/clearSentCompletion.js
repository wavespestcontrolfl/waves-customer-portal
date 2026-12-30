// A closeout saved on this device whose send went out while nothing here was watching: a held send finishes on the server up to a
// minute after its sheet closed, and an app closed or reloaded in that minute never deletes its copy. Asks the server about that exact
// send, by its own key, and deletes the copy only when it is finished. No signal, no answer, another submission's completion or one
// still running all leave it saved.
import { adminFetch } from '../utils/admin-fetch';
import { deleteFastCompletionAttempt, getFastCompletionAttempt } from './completion-resume-store';

/** True when the saved closeout was sent, so it is no longer one to send. */
export default async function clearSentCompletion(serviceId, operatorId) {
  try {
    const { attempt } = await getFastCompletionAttempt(serviceId, operatorId);
    const key = attempt?.body?.idempotencyKey;
    if (!key) return false;
    const status = await adminFetch(`/admin/dispatch/${serviceId}/completion-status?idempotencyKey=${encodeURIComponent(key)}`);
    if (status?.state !== 'succeeded') return false;
    await deleteFastCompletionAttempt(serviceId, operatorId, attempt.body);
    return true;
  } catch {
    return false;
  }
}
