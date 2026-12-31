// A closeout saved on this device whose send went out while nothing here was watching: a held send finishes on the server up to a
// minute after its sheet closed, and an app closed or reloaded in that minute never deletes its copy. Asks the server about that exact
// send, by its own key, and deletes the copy only when it is finished. No signal, no answer, another submission's completion or one
// still running all leave it saved.
import { adminFetch } from '../utils/admin-fetch';
import { deleteFastCompletionAttempt, getFastCompletionAttempt } from './completion-resume-store';

/** True when the saved closeout was sent and no copy is left: a newer one saved meanwhile stays, and stays listed. */
export default async function clearSentCompletion(serviceId, operatorId) {
  try {
    const { attempt } = await getFastCompletionAttempt(serviceId, operatorId);
    const key = attempt?.body?.idempotencyKey;
    if (!key) return false;
    const status = await adminFetch(`/admin/dispatch/${serviceId}/completion-status?idempotencyKey=${encodeURIComponent(key)}`);
    if (status?.state !== 'succeeded') return false;
    if (await deleteFastCompletionAttempt(serviceId, operatorId, attempt.body)) return true;
    const left = await getFastCompletionAttempt(serviceId, operatorId); // another scan may have deleted it first
    return left.available && !left.attempt;
  } catch {
    return false;
  }
}
