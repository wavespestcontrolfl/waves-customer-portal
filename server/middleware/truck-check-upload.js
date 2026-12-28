// Pictures on a truck check, held in memory: each file's field is `photos:` and the equipment id or truck part it shows.
// The answers ride beside them as JSON in the field `check`. A check without pictures is plain JSON and passes through.
const multer = require('multer');

const PHOTO_MAX_MB = 5;
const MAX_CHECK_PHOTOS = 16;
const FIELD = 'photos:';
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PHOTO_MAX_MB * 1024 * 1024, files: MAX_CHECK_PHOTOS },
}).any();

function refusal(err) {
  if (err.code === 'LIMIT_FILE_SIZE') return [413, `A photo can be up to ${PHOTO_MAX_MB} MB.`];
  if (err instanceof multer.MulterError) return [400, `A truck check holds up to ${MAX_CHECK_PHOTOS} photos.`];
  return null;
}

function byLine(files = []) {
  const lines = new Map();
  for (const file of files) {
    const line = file.fieldname.startsWith(FIELD) ? file.fieldname.slice(FIELD.length) : '';
    lines.set(line, [...(lines.get(line) || []), file]);
  }
  return lines;
}

module.exports = function truckCheckUpload(req, res, next) {
  upload(req, res, (err) => {
    if (err) {
      const [status, error] = refusal(err) || [];
      return status ? res.status(status).json({ error }) : next(err);
    }
    req.checkPhotos = byLine(req.files);
    if (typeof req.body?.check !== 'string') return next();
    try {
      req.body = JSON.parse(req.body.check);
    } catch {
      return res.status(400).json({ error: 'The check could not be read.' });
    }
    return next();
  });
};
