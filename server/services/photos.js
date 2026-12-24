const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const config = require('../config');
const logger = require('./logger');
const { v4: uuidv4 } = require('uuid');

const s3Client = new S3Client({
  region: config.s3.region,
  credentials: {
    accessKeyId: config.s3.accessKeyId,
    secretAccessKey: config.s3.secretAccessKey,
  },
});

const PhotoService = {
  /**
   * TTL for presigned VIEW urls on customer-dwell surfaces — tokenized
   * report/track/document pages and the logged-in portal. URLs are minted
   * per page-load, so this only has to cover in-page DWELL (backgrounded
   * tabs, lazy-loaded photo sliders), not link age: 5–15 minute links left
   * swiped-to report slides blank once the customer had the page open a
   * while (owner-reported 2026-07-11). 24h covers any realistic session
   * while keeping a leaked URL's reach bounded.
   */
  CUSTOMER_DWELL_TTL_SECONDS: 24 * 60 * 60,

  /**
   * Generate a presigned URL for uploading a photo from the field
   * Tech's mobile app uploads directly to S3 via this URL
   */
  async getUploadUrl(serviceRecordId, photoType, fileExtension = 'jpg') {
    const key = `${config.s3.photoPrefix}${serviceRecordId}/${photoType}_${uuidv4()}.${fileExtension}`;

    const command = new PutObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
      ContentType: `image/${fileExtension}`,
    });

    const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
    logger.info(`Upload URL generated for ${key}`);
    return { url, key };
  },

  /**
   * Generate a presigned URL for viewing a photo
   * Customer portal uses these to display before/after images
   */
  async getViewUrl(s3Key, expiresIn = 300) {
    const command = new GetObjectCommand({
      Bucket: config.s3.bucket,
      Key: s3Key,
    });

    return getSignedUrl(s3Client, command, { expiresIn });
  },

  /**
   * Generate a short-lived URL that downloads an existing private object.
   * The filename is forced through S3's signed response headers so customer
   * documents do not inherit an opaque object-key name.
   */
  async getDownloadUrl(s3Key, fileName = 'document', expiresIn = 900) {
    const safeName = String(fileName || 'document')
      .replace(/[\r\n"\\]/g, '_')
      .replace(/[^\x20-\x7E]/g, '_')
      .trim()
      .slice(0, 180) || 'document';
    const command = new GetObjectCommand({
      Bucket: config.s3.bucket,
      Key: s3Key,
      ResponseContentDisposition: `attachment; filename="${safeName}"`,
    });

    return getSignedUrl(s3Client, command, { expiresIn });
  },

  /**
   * Fetch a photo's raw bytes from S3. This is THE reader for a private
   * photo object's bytes — every consumer that needs the actual pixels
   * (vision/OCR input, an admin-side resize) goes through this, not its
   * own S3Client, so there is one place that knows how to read this bucket.
   * Returns { buffer, contentType } or throws.
   */
  async getPhotoBuffer(s3Key, { maxBytes = 0, signal } = {}) {
    const tooLarge = () => Object.assign(new Error('Stored file exceeds size limit'), { code: 'OBJECT_TOO_LARGE' });
    const res = await s3Client.send(new GetObjectCommand({ Bucket: config.s3.bucket, Key: s3Key }), ...(signal ? [{ abortSignal: signal }] : []));
    // The client's own signal ends with the headers; this stops the download too.
    signal?.addEventListener('abort', () => res.Body.destroy?.(new Error('Storage read aborted')), { once: true });
    const contentType = res.ContentType || 'image/jpeg';
    if (!maxBytes) return { buffer: Buffer.from(await res.Body.transformToByteArray()), contentType };
    if (Number(res.ContentLength) > maxBytes) { if (res.Body.destroy) res.Body.destroy(); throw tooLarge(); }
    if (!res.Body[Symbol.asyncIterator]) {
      const bytes = await res.Body.transformToByteArray();
      if (bytes.length > maxBytes) throw tooLarge();
      return { buffer: Buffer.from(bytes), contentType };
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of res.Body) {
      total += chunk.length;
      if (total > maxBytes) { if (res.Body.destroy) res.Body.destroy(); throw tooLarge(); }
      chunks.push(chunk);
    }
    return { buffer: Buffer.concat(chunks, total), contentType };
  },

  /**
   * Fetch a photo's raw bytes from S3 as base64 (for vision/OCR input).
   * Returns { data, mimeType } or throws.
   */
  async getPhotoBase64(s3Key) {
    const { buffer, contentType } = await PhotoService.getPhotoBuffer(s3Key);
    return {
      data: buffer.toString('base64'),
      mimeType: contentType,
    };
  },

  /**
   * Write raw image bytes directly to S3 through the shared bucket client.
   */
  async putPhotoBuffer(s3Key, buffer, contentType = 'image/jpeg', metadata = undefined) {
    const command = new PutObjectCommand({
      Bucket: config.s3.bucket,
      Key: s3Key,
      Body: buffer,
      ContentType: contentType,
      ...(metadata ? { Metadata: metadata } : {}),
    });
    await s3Client.send(command);
    return s3Key;
  },

  /**
   * Delete a photo from S3
   */
  async deletePhoto(s3Key) {
    const command = new DeleteObjectCommand({
      Bucket: config.s3.bucket,
      Key: s3Key,
    });

    await s3Client.send(command);
    logger.info(`Photo deleted: ${s3Key}`);
  },
};

module.exports = PhotoService;
