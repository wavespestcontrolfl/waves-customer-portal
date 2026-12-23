const MAX_BYTES = 25 * 1024 * 1024;

// The pictures one email carries, ready to show: each as a data: address, because the
// email's frame has no sign-in to fetch them with. Read live from Gmail, since the synced
// rows skip unnamed files and do not record a picture's cid. `missed` counts the ones that
// did not load, so the screen can say so.
async function loadPictures(gmailId, gmail) {
  const files = (await gmail.listMessageFiles(gmailId)).filter((file) => /^image\/[\w.+-]+$/i.test(file.contentType || ''));
  let room = MAX_BYTES;
  const loaded = await Promise.all(files.map(async ({ load, size, filename, contentType, cid }) => {
    room -= size;
    if (room < 0) return null;
    const content = await load().catch(() => null);
    return content && { cid: cid || null, name: filename || 'Picture', src: `data:${contentType};base64,${content.toString('base64')}` };
  }));
  const pictures = loaded.filter(Boolean);
  return { pictures, missed: files.length - pictures.length };
}

module.exports = { loadPictures };
