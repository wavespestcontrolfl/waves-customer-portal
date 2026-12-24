const multer = require('multer');

// One image in the `photo` field, held in memory: the staff photo of a product or a piece of equipment.
const onePhoto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } }).single('photo');
const readPhoto = (req, res, next) => onePhoto(req, res, (err) => (err instanceof multer.MulterError
  ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The photo is larger than 15 MB' : 'Send one photo' }) : next(err)));

module.exports = readPhoto;
