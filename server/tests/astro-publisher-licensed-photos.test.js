/**
 * Licensed identification photos in the Astro publisher (C3; Codex r3/r6/r9 on
 * #5216). In-article AI body-image generation is permanently off; identification
 * posts use licensed-library files ALREADY COMMITTED in the Astro repo and
 * embedded by local path — the publisher never fetches, converts, re-hosts, or
 * generates anything. It checks and pins licensed photos at publish time and
 * re-validates them as-merged at PR merge time, while leaving non-identification
 * posts untouched.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/content-astro/github-client', () => ({
  createBranch: jest.fn(),
  getFile: jest.fn().mockResolvedValue(null),
  putFile: jest.fn(),
  createPr: jest.fn(),
  createIssueComment: jest.fn(),
  listDir: jest.fn().mockResolvedValue([]),
}));

const gh = require('../services/content-astro/github-client');
const pub = require('../services/content-astro/astro-publisher');
const { PHOTO_LIBRARY, photoAttributionLine, isIdentificationPost } = require('../services/content/licensed-photo-library');

const { resolveBodyImages, assertBodyImagesAtHead } = pub._internals;
const PHOTO = PHOTO_LIBRARY.find((e) => e.catalog_slug === 'fire-ant');
const MOUND = PHOTO_LIBRARY.find((e) => e.catalog_slug === 'fire-ant-mound');

async function tinyWebpBase64(r) {
  const sharp = require('sharp');
  const buf = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r, g: 40, b: 200 - r } } })
    .composite([{ input: Buffer.from(`<svg width="64" height="64"><rect x="${r % 40}" y="8" width="20" height="40" fill="white"/></svg>`), top: 0, left: 0 }])
    .webp().toBuffer();
  return buf.toString('base64');
}

async function mockCommittedLibraryFiles() {
  const files = new Map([
    [`public${PHOTO.src}`, { raw: { content: await tinyWebpBase64(10), sha: 'p1' }, sha: 'p1' }],
    [`public${MOUND.src}`, { raw: { content: await tinyWebpBase64(150), sha: 'p2' }, sha: 'p2' }],
  ]);
  gh.getFile.mockImplementation(async (path) => files.get(path) || null);
}

afterEach(() => {
  delete global.fetch;
  jest.clearAllMocks();
  gh.getFile.mockReset();
  gh.getFile.mockResolvedValue(null);
  gh.listDir.mockResolvedValue([]);
});

function diagnosticBody(photos) {
  return [
    '<BottomLineBox verdict="Yes, fire ants sting." recommendation="Keep kids off the mound." />',
    '',
    '## What they look like',
    '',
    'Reddish workers on sandy soil.',
    '',
    ...photos.flatMap((p) => [`![${p.alt}](${p.src})`, '', photoAttributionLine(p), '']),
    '## Where you find them',
    '',
    'Open, sunny lawns.',
  ].join('\n');
}

describe('resolveBodyImages — identification posts & non-identification passthrough', () => {
  test('a library photo publishes by its committed local path and is pinned: no fetch, no new files, no generation', async () => {
    await mockCommittedLibraryFiles();
    global.fetch = jest.fn();
    const body = diagnosticBody([PHOTO]);
    const result = await resolveBodyImages({
      frontmatter: { post_type: 'diagnostic', title: 'Fire Ant Identification' },
      slug: 'pest-control/fire-ant-id', body, mdx: true,
    });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      body,
      files: [],
      images: [],
      newAlts: [],
      pinned: [{ repoPath: `public${PHOTO.src}`, sha: 'p1' }],
    });
  });

  test('a diagnostic post with NO photo publishes with zero body images — never generated art', async () => {
    global.fetch = jest.fn();
    const body = diagnosticBody([]);
    const result = await resolveBodyImages({
      frontmatter: { post_type: 'diagnostic', title: 'Fire Ant Identification' },
      slug: 'pest-control/fire-ant-id', body, mdx: true,
    });
    expect(result.files).toEqual([]);
    expect(result.body).toBe(body);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('a diagnostic photo that is not committed (or is a remote URL) parks with BLOG_BODY_IMAGES_FAILED', async () => {
    const missingBody = diagnosticBody([PHOTO]);
    await expect(resolveBodyImages({
      frontmatter: { post_type: 'diagnostic', title: 'Fire Ant Identification' },
      slug: 'pest-control/fire-ant-id', body: missingBody, mdx: true,
    })).rejects.toMatchObject({ code: 'BLOG_BODY_IMAGES_FAILED' });

    const remoteBody = diagnosticBody([{ ...PHOTO, src: 'https://upload.wikimedia.org/wikipedia/commons/c/ce/Red_Imported_Fire_Ant.jpg' }]);
    await expect(resolveBodyImages({
      frontmatter: { post_type: 'diagnostic', title: 'Fire Ant Identification' },
      slug: 'pest-control/fire-ant-id', body: remoteBody, mdx: true,
    })).rejects.toMatchObject({ code: 'BLOG_BODY_IMAGES_FAILED' });
  });

  test('a non-identification post passes through untouched and unchecked', async () => {
    const body = 'Intro.\n\n![Some picture](/images/blog/other/missing.webp)';
    const result = await resolveBodyImages({
      frontmatter: { post_type: 'how-to', title: 'How to' },
      slug: 'pest-control/how', body, mdx: true,
    });
    expect(result).toMatchObject({ body, files: [], pinned: [] });
    expect(gh.getFile).not.toHaveBeenCalled();
  });

  test('stripManagedBodyImages never strips a licensed library photo', () => {
    const body = [
      '## A rewritten heading',
      '',
      '![an old managed picture](/images/blog/pest-control/fire-ant-id/body-7.webp)',
      '',
      `![${PHOTO.alt}](${PHOTO.src})`,
      '',
      photoAttributionLine(PHOTO),
    ].join('\n');
    const stripped = pub.stripManagedBodyImages(body, 'pest-control/fire-ant-id');
    expect(stripped).not.toContain('body-7.webp');
    expect(stripped).toContain(`![${PHOTO.alt}](${PHOTO.src})`);
    expect(stripped).toContain(photoAttributionLine(PHOTO));
  });

  test('the publisher carries neither fetch/re-host nor paid body-image generation machinery', () => {
    for (const name of [
      'rehostLicensedIdentificationPhotos', 'fetchAndVerifyLicensedPhoto', 'assertLicensedPhotoUrlAllowed',
      'readCappedResponseBody', 'LICENSED_PHOTO_ALLOWED_HOSTS', 'LICENSED_PHOTO_MAX_BYTES', 'matchLicensedPhotoLine',
      'bodyImageSlots', 'insertBodyImages', 'BODY_IMAGE_MIN', 'BODY_IMAGE_SHOTS',
    ]) {
      expect(pub._internals[name]).toBeUndefined();
    }
  });
});

describe('assertBodyImagesAtHead — identification-post merge-time verification', () => {
  const FILE = 'src/content/blog/pest-control/fire-ant-id.mdx';
  const post = (postType) => [
    '---',
    'title: Fire Ant Identification',
    `post_type: ${postType}`,
    '---',
    '<BottomLineBox verdict="Yes." recommendation="Call a pro." />',
    '',
    'Fire ants build sandy mounds in Florida yards.',
    '',
  ].join('\n');

  test('a non-identification post is a no-op', async () => {
    expect(await assertBodyImagesAtHead({ frontmatter: {}, branch: 'b' })).toEqual({ ok: true, reason: 'not_identification_post' });
    expect(await assertBodyImagesAtHead({ frontmatter: { post_type: 'how-to' }, branch: 'b' })).toEqual({ ok: true, reason: 'not_identification_post' });
    gh.getFile.mockImplementation(async (path) => (path === FILE ? { content: post('how-to'), sha: 'abc' } : null));
    expect(await assertBodyImagesAtHead({ frontmatter: {}, branch: 'content/x', filePath: FILE })).toEqual({ ok: true, reason: 'not_identification_post' });
  });

  test('a diagnostic post with zero body images passes the merge-time check', async () => {
    gh.getFile.mockImplementation(async (path) => (path === FILE ? { content: post('diagnostic'), sha: 'abc' } : null));
    const r = await assertBodyImagesAtHead({ frontmatter: {}, branch: 'content/x', filePath: FILE });
    expect(r.reason).toBeNull();
    expect(r).toMatchObject({ ok: true });
  });

  test('an identification post runs the full as-merged check and withholds when its file or photo is missing', async () => {
    const r = await assertBodyImagesAtHead({ frontmatter: { post_type: 'diagnostic', title: 'Fire ants', slug: 'fire-ant-id', category: 'pest-control' }, branch: 'b' });
    expect(r.ok).toBe(false);
    expect(r.reason).not.toBe('not_identification_post');
  });

  test('publisher and merge-time check share one predicate', () => {
    expect(isIdentificationPost({ post_type: 'diagnostic' })).toBe(true);
    expect(isIdentificationPost({ post_type: ' Diagnostic ' })).toBe(false);
    expect(isIdentificationPost({ page_type: 'diagnostic' })).toBe(true);
    expect(isIdentificationPost({ post_type: 'how-to' })).toBe(false);
    expect(isIdentificationPost(null)).toBe(false);
  });
});
