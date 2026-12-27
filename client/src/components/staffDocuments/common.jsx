import { adminFetch } from '../../lib/adminFetch';
import { etDateString, formatETDateTime } from '../../lib/timezone';

export function signedNameValid(value) {
  const cleaned = String(value || '').replace(/\s+/g, ' ').trim();
  return cleaned.length >= 3 && cleaned.length <= 180 && /^\S+(\s+\S+)+$/.test(cleaned);
}

export async function request(path, body, signal) {
  const response = await adminFetch(`/tech/staff-documents${path}`, {
    method: body === undefined ? 'GET' : 'POST', signal,
    body,
  }).catch((failure) => { throw failure.name === 'AbortError' ? failure : new Error('Check your connection and try again.'); });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw Object.assign(new Error(payload.error || 'Unable to load staff documents.'), { status: response.status });
  }
  return response.headers.get('content-type')?.includes('application/pdf') ? response.blob() : response.json();
}

export function dateLabel(value) {
  return value ? formatETDateTime(value, { dateStyle: 'medium', timeStyle: 'short' }) : 'Not issued';
}

export function reviewLabel(value) {
  if (!value) return 'Unscheduled';
  return `${value}${value < etDateString() ? ' — review overdue' : ''}`;
}
