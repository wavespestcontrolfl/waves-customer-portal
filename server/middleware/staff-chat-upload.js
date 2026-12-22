// Photos on an Message office message (multipart field `photos`), held in memory. A refused upload answers in plain words.
const multer = require('multer');
const { MAX_PHOTOS } = require('../services/staff-chat');

const PHOTO_MAX_MB = 5;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PHOTO_MAX_MB * 1024 * 1024, files: MAX_PHOTOS },
}).array('photos', MAX_PHOTOS);

module.exports = function staffChatUpload(req, res, next) {
  upload(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `A photo can be up to ${PHOTO_MAX_MB} MB.` });
    if (err instanceof multer.MulterError) return res.status(400).json({ error: `A message holds up to ${MAX_PHOTOS} photos.` });
    return next(err);
  });
};
