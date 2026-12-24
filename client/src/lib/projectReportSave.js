// The requests that save a project report: its fields, its photos and the WDO signature.
import { adminFetch } from './adminFetch';

async function answerOf(response, fallback) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || fallback);
  return body;
}

/** Updates the saved report, or creates it with `createOnly` added. Returns the report. */
export async function saveReportFields(project, fields, createOnly) {
  const response = project
    ? await adminFetch(`/admin/projects/${project.id}`, { method: 'PUT', body: fields })
    : await adminFetch('/admin/projects', { method: 'POST', body: { ...fields, ...createOnly } });
  return (await answerOf(response, 'Save failed')).project || project;
}

async function uploadPhoto(projectId, { file, category, caption }) {
  const body = new FormData();
  body.append('photo', file);
  if (category) body.append('category', category);
  if (caption) body.append('caption', caption);
  await answerOf(await adminFetch(`/admin/projects/${projectId}/photos`, { method: 'POST', body, headers: {} }), 'upload failed');
}

/** Uploads one by one, so progress stays accurate. Returns { id, reason } for each photo that failed. */
export async function uploadPhotos(projectId, photos, onProgress) {
  const failed = [];
  onProgress({ done: 0, total: photos.length });
  for (const [index, photo] of photos.entries()) {
    try {
      await uploadPhoto(projectId, photo);
    } catch (error) {
      failed.push({ id: photo.id, reason: `${photo.file.name}: ${error.message || 'upload failed'}` });
    }
    onProgress({ done: index + 1, total: photos.length });
  }
  return failed;
}

export async function saveWdoSignature(projectId, ink) {
  const response = await adminFetch(`/admin/projects/${projectId}/wdo-signature`, { method: 'POST', body: ink });
  const saved = await answerOf(response, 'Could not save the signature');
  return { signed: true, signer_name: saved.signer_name || ink.signer_name, signed_at: saved.signed_at || new Date().toISOString() };
}

/** The filled FDACS-13645 for the saved report, as a link the browser can open for a minute. */
export async function fdacsFormUrl(projectId) {
  const response = await adminFetch(`/admin/projects/${projectId}/fdacs-pdf`);
  if (!response.ok) await answerOf(response, 'Could not generate the filled FDACS-13645 PDF');
  const url = URL.createObjectURL(await response.blob());
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return url;
}
