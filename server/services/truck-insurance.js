/**
 * The insurance card of the signed-in person's own truck (owner 2026-12-31), for a traffic stop.
 *
 * company_documents also holds private staff files and stays admin only. This reads one row of it: the newest insurance
 * file, not archived, that the office tied to the truck assigned to the login. Nothing in the request picks a truck or a file.
 */
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const config = require('../config');
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { safeDownloadFilename } = require('../utils/staff-upload-validation');
const { truckForTechnician } = require('./truck-kit');

const LINK_SECONDS = 300;
// What a phone draws in the page. Anything else opens by itself.
const PICTURE_TYPES = new Set(['jpg', 'jpeg', 'png', 'webp']);

const s3 = new S3Client({
  region: config.s3.region,
  credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
});

function signedLink(file) {
  if (!config.s3.bucket) throw new Error('S3 not configured');
  return getSignedUrl(s3, new GetObjectCommand({
    Bucket: config.s3.bucket,
    Key: file.s3_key,
    ResponseContentDisposition: `inline; filename="${safeDownloadFilename(file.file_name)}"`,
    ResponseCacheControl: 'private, no-store',
  }), { expiresIn: LINK_SECONDS });
}

// { truck, card }: truck is null for a login without one, card is null when the office has put none on file.
async function insuranceCardFor(technicianId, conn = db) {
  const truck = await truckForTechnician(technicianId, conn);
  if (!truck) return { truck: null, card: null };
  const file = await conn('company_documents')
    .where({ equipment_id: truck.id, category: 'insurance', is_archived: false })
    .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
    .first('id', 's3_key', 'file_name', 'file_type', 'expiration_date');
  const named = { id: truck.id, name: truck.name };
  if (!file) return { truck: named, card: null };
  const expires = file.expiration_date ? dateOnlyString(file.expiration_date) : null;
  return {
    truck: named,
    card: {
      id: file.id,
      url: await signedLink(file),
      picture: PICTURE_TYPES.has(String(file.file_type || '').toLowerCase()),
      expires,
      expired: Boolean(expires && expires < etDateString()),
    },
  };
}

module.exports = { insuranceCardFor };
