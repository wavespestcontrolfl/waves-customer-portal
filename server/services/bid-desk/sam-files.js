'use strict';

/**
 * The files of a SAM.gov notice. The API lists them as `resourceLinks`; each link answers with a redirect that carries the
 * file's name. They are public, so no key is sent. An address is always built here from the file's id, never followed as given.
 */
const LINK = /^https:\/\/sam\.gov\/api\/prod\/opps\/v3\/opportunities\/resources\/files\/([0-9a-f]{32})\/download/i;
const TIMEOUT_MS = 30 * 1000;
const MAX_FILES = 40;

const asUuid = (hex) => hex.toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const addressOf = (id) => `https://sam.gov/api/prod/opps/v3/opportunities/resources/files/${id.replace(/-/g, '')}/download`;

/** The ids of the files a notice lists. */
const fileIds = (notice) => [...new Set((Array.isArray(notice?.resourceLinks) ? notice.resourceLinks : [])
  .map((link) => LINK.exec(String(link))?.[1]).filter(Boolean).map(asUuid))].slice(0, MAX_FILES);

// "…&response-content-disposition=attachment; filename=Attachment+2+WORK+STATEMENT.docx", encoded once or twice.
function nameFrom(location) {
  try {
    const said = new URL(location).searchParams.get('response-content-disposition') || '';
    const name = decodeURIComponent((/filename\*?="?(?:UTF-8'')?([^";]+)/i.exec(said)?.[1] || '').replace(/\+/g, ' ')).trim();
    return name.slice(0, 200) || null;
  } catch {
    return null;
  }
}

/**
 * [{ id, name }] for the ids given; a name already known is not asked for again. A file whose name does not come back is
 * left out, and the next daily run asks again.
 */
async function nameFiles(ids, known, fetchImpl) {
  const names = new Map((known || []).map((file) => [file.id, file.name]));
  const files = [];
  for (const id of ids) {
    const name = names.get(id) || await fetchImpl(addressOf(id), { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
      .then((res) => nameFrom(res.headers.get('location')), () => null);
    if (name) files.push({ id, name });
  }
  return files;
}

/** One file's bytes. Throws when SAM.gov does not hand it over or it is over the limit. */
async function downloadFile(id, maxBytes) {
  const res = await fetch(addressOf(id), { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok || Number(res.headers.get('content-length')) > maxBytes) throw new Error(`SAM.gov file: HTTP ${res.status}`);
  // The size is not always announced, so it is counted as it arrives. Leaving the loop closes the download.
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('SAM.gov file: over the size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

module.exports = { fileIds, nameFiles, downloadFile };
