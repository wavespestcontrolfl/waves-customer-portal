// Files staff attach to an email: stored privately when picked, read back when the email goes out.
const { randomUUID } = require('crypto');
const multer = require('multer');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const config = require('../../config');
const db = require('../../models/db');

// Gmail takes 25 MB with attachments encoded, which grows them by about a third.
const MAX_BYTES = 18 * 1024 * 1024;
const MAX_FILES = 20;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TOO_LARGE = 'Attachments can add up to 18 MB at most.';
// The types Gmail refuses to send (support.google.com/mail/answer/6590).
const BLOCKED = new Set(('ade adp apk appx appxbundle bat cab chm cmd com cpl diagcab diagcfg diagpkg dll dmg ex ex_ exe hta img ins iso isp jar jnlp js jse '
  + 'lib lnk mde mjs msc msi msix msixbundle msp mst nsh pif ps1 scr sct shb sys vb vbe vbs vhd vxd wsc wsf wsh xll').split(' '));

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey } : undefined,
});
const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: MAX_BYTES, files: 1 } }).single('file');

// One file in the multipart field `file`, held in memory. A refused upload answers in plain words.
function receiveFile(req, res, next) {
  upload(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: TOO_LARGE });
    if (err) return res.status(400).json({ error: 'The file could not be read. Try again.' });
    if (!req.file?.size) return res.status(400).json({ error: 'That file is empty.' });
    if (BLOCKED.has(req.file.originalname.split('.').pop().trim().toLowerCase())) return res.status(415).json({ error: 'Gmail does not send this type of file.' });
    return next();
  });
}

// The name the recipient sees: no folders or control characters, and its ending survives a cut.
const fileName = (name) => name.replace(/^.*[\\/]/, '').replace(/\p{C}/gu, '').trim().replace(/^(.{180}).*?(\.[^.]{1,12})?$/su, '$1$2') || 'file';

async function storeFile({ buffer, originalname, mimetype }, createdBy) {
  const id = randomUUID(), key = `email-files/${id}`;
  await s3.send(new PutObjectCommand({ Bucket: config.s3.bucket, Key: key, Body: buffer, ContentType: 'application/octet-stream' }));
  const [row] = await db('email_files').insert({
    id, name: fileName(originalname), content_type: /^[\w.+-]+\/[\w.+-]+$/.test(mimetype) ? mimetype.slice(0, 255) : 'application/octet-stream', size: buffer.length, s3_key: key, created_by: createdBy || null,
  }).returning(['id', 'name', 'size']);
  return row;
}

// The files a send names: { files: [{ id, name, size }] } in that order, {} for none, or { error }.
async function chosenFiles({ fileIds }) {
  if (fileIds === undefined || fileIds === null) return {};
  if (!Array.isArray(fileIds) || fileIds.length > MAX_FILES || !fileIds.every((id) => UUID_RE.test(id))) return { error: `An email can carry up to ${MAX_FILES} files.` };
  if (!fileIds.length) return {};
  // Choosing a file starts its KEEP_DAYS again, in one step with the check that it is still here (see deleteOldFiles).
  const rows = await db('email_files').whereIn('id', fileIds).update({ created_at: db.fn.now() }).returning(['id', 'name', 'size']);
  const files = [...new Set(fileIds)].map((id) => rows.find((row) => row.id === id.toLowerCase()));
  if (files.includes(undefined)) return { error: 'An attached file is no longer here. Remove it and attach it again.' };
  if (totalSize(files) > MAX_BYTES) return { error: TOO_LARGE };
  return { files };
}

const totalSize = (files) => (files || []).reduce((sum, file) => sum + file.size, 0);

// The attachments themselves. It throws rather than send an email without one of its files.
async function loadFiles(files, conn = db) {
  if (!files?.length) return undefined;
  try {
    const rows = await conn('email_files').whereIn('id', files.map(({ id }) => id));
    const attachments = [];
    for (const { id } of files) {
      const row = rows.find((candidate) => candidate.id === id);
      const { Body } = await s3.send(new GetObjectCommand({ Bucket: config.s3.bucket, Key: row.s3_key }));
      attachments.push({ filename: row.name, contentType: row.content_type, content: Buffer.from(await Body.transformToByteArray()) });
    }
    return attachments;
  } catch (err) {
    const operatorMessage = 'An attached file could not be opened. Nothing was sent. Try again.';
    throw Object.assign(new Error(operatorMessage), { operatorMessage });
  }
}

// The nightly cleanup: a sent email keeps its attachments in Gmail, so a stored copy is only for a draft or a
// scheduled email. It goes KEEP_DAYS after it was uploaded or last chosen for an email, or after a scheduled email
// that carried it was last touched.
const KEEP_DAYS = 30;
async function deleteOldFiles(limit = 200) {
  const cutoff = db.raw(`now() - interval '${KEEP_DAYS} days'`);
  const rows = await db('email_files as f').where('f.created_at', '<', cutoff)
    .whereNotExists(db('scheduled_emails as s').select(db.raw('1')).whereRaw("s.files @> jsonb_build_array(jsonb_build_object('id', f.id))")
      .where((q) => q.whereNotIn('s.status', ['sent', 'cancelled']).orWhere('s.updated_at', '>=', cutoff)))
    .orderBy('f.created_at').limit(limit).select('f.id', 'f.s3_key');
  return deleteStored(rows, (q) => q.where('created_at', '<', cutoff));
}

async function deleteStored(rows, stillDue = (q) => q) {
  let deleted = 0, failed = 0;
  for (const row of rows) {
    try {
      deleted += await db.transaction(async (trx) => {
        // The row goes first, and only if nobody chose it since the list was read; an email choosing it now waits
        // for this to finish, then finds it gone. If storage refuses, the row comes back for the next night.
        const gone = await stillDue(trx('email_files').where({ id: row.id })).del();
        if (gone) await s3.send(new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: row.s3_key }));
        return gone;
      });
    } catch { failed += 1; }
  }
  if (failed) throw new Error(`${failed} of ${rows.length} email file(s) could not be deleted`);
  return deleted;
}
const deleteFiles = async (ids) => deleteStored(await db('email_files').whereIn('id', ids).select('id', 's3_key'));

module.exports = { deleteOldFiles, deleteFiles, UUID_RE, MAX_BYTES, receiveFile, storeFile, chosenFiles, totalSize, loadFiles };
