const express = require('express');
const http = require('http');
const {
  SCORE_CLIP_PREFIX,
  saveScoreClip,
  listSessionClips,
  loadClipAudio,
  deleteScoreClip,
  deleteSessionClips,
  deleteExpiredScoreClips,
} = require('../services/dictation-score-storage');

function createFakeS3() {
  const store = new Map();
  return {
    store,
    async send(cmd) {
      const name = cmd.constructor.name;
      if (name === 'PutObjectCommand') {
        store.set(cmd.input.Key, {
          Body: Buffer.from(cmd.input.Body),
          ContentType: cmd.input.ContentType,
          ServerSideEncryption: cmd.input.ServerSideEncryption,
          LastModified: new Date(),
        });
        return {};
      }
      if (name === 'GetObjectCommand') {
        const hit = store.get(cmd.input.Key);
        if (!hit) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: hit.Body };
      }
      if (name === 'ListObjectsV2Command') {
        const prefix = cmd.input.Prefix || '';
        const Contents = [...store.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([Key, v]) => ({ Key, LastModified: v.LastModified }));
        return { Contents, IsTruncated: false };
      }
      if (name === 'DeleteObjectsCommand') {
        for (const { Key } of cmd.input.Delete.Objects) store.delete(Key);
        return {};
      }
      throw new Error(`Unexpected S3 command ${name}`);
    },
  };
}

describe('dictation-score-storage', () => {
  test('saves encrypted clips, replaces stale container extensions on redo, lists, loads, and expires at 30d', async () => {
    const s3 = createFakeS3();
    const deps = { s3, bucket: 'waves-private-test' };
    const sid = '11111111-2222-3333-4444-555555555555';

    const first = await saveScoreClip({
      sessionId: sid, speaker: 'owner', pass: 'filters_on', lineNumber: 1,
      buffer: Buffer.from('webm-audio'), mimeType: 'audio/webm', ext: 'webm', durationSeconds: 7.4,
      captureMeta: { echoCancellation: true, sampleRate: 48000 },
    }, deps);
    expect(first.audioKey).toBe(`${SCORE_CLIP_PREFIX}${sid}/owner/filters_on/line-01.webm`);
    expect(s3.store.get(first.audioKey).ServerSideEncryption).toBe('AES256');

    // Re-recording the same slot as mp4 writes new clip before removing old .webm, and delete errors surface.
    const ops = [];
    const origSend = s3.send.bind(s3);
    s3.send = async (cmd) => {
      ops.push(cmd.constructor.name);
      return origSend(cmd);
    };
    const redo = await saveScoreClip({
      sessionId: sid, speaker: 'owner', pass: 'filters_on', lineNumber: 1,
      buffer: Buffer.from('mp4-audio'), mimeType: 'audio/mp4', ext: 'mp4', durationSeconds: 6.9,
    }, deps);
    expect(ops.indexOf('DeleteObjectsCommand')).toBeGreaterThan(ops.lastIndexOf('PutObjectCommand'));
    expect(s3.store.has(first.audioKey)).toBe(false);
    expect((await loadClipAudio(redo.audioKey, deps)).toString()).toBe('mp4-audio');

    // Partial DeleteObjectsCommand error throws instead of reporting deleted.
    const errS3 = { send: async (cmd) => (cmd.constructor.name === 'ListObjectsV2Command' ? { Contents: [{ Key: first.audioKey }], IsTruncated: false } : { Errors: [{ Key: first.audioKey, Code: 'AccessDenied' }] }) };
    await expect(deleteSessionClips(sid, { s3: errS3, bucket: 'waves-private-test' })).rejects.toThrow(/Failed to delete/);

    const listed = await listSessionClips(sid, deps);
    expect(listed).toHaveLength(1);
    expect(listed[0].ext).toBe('mp4');

    // 31-day-old objects are deleted by deleteExpiredScoreClips; fresh ones stay.
    for (const v of s3.store.values()) v.LastModified = new Date(Date.now() - 31 * 86400000);
    const dry = await deleteExpiredScoreClips({ maxAgeDays: 30, dryRun: true }, deps);
    expect(dry.expiredCount).toBe(2);
    expect(dry.deleted).toBe(0);
    const swept = await deleteExpiredScoreClips({ maxAgeDays: 30, dryRun: false }, deps);
    expect(swept.deleted).toBe(2);
    expect(s3.store.size).toBe(0);

    // Rejects path traversal keys and invalid speakers/passes.
    await expect(loadClipAudio('other-prefix/secret.pdf', deps)).rejects.toThrow(/Invalid/);
    await expect(deleteScoreClip({ sessionId: sid, speaker: 'customer', pass: 'filters_on', lineNumber: 1 }, deps)).rejects.toThrow(/Speaker/);
    expect(await deleteSessionClips(sid, deps)).toBe(0);
  });
});

describe('admin-mic-test route auth & validation', () => {
  let server;
  let baseUrl;
  let currentRole = 'admin';

  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../middleware/admin-auth', () => ({
      adminAuthenticate: (req, res, next) => {
        if (req.headers['x-no-auth']) return res.status(401).json({ error: 'Unauthorized' });
        req.technicianId = 'tech-1';
        req.adminUser = { id: 'tech-1', role: currentRole };
        req.user = { id: 'tech-1', role: currentRole };
        return next();
      },
      requireAdmin: (req, res, next) => (req.adminUser?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
    }));
    const router = require('../routes/admin-mic-test');
    const app = express();
    app.use('/api/admin/mic-test', router);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  test('blocks technicians with 403 and unauthenticated callers with 401; serves 25 lines and creates sessions for admin', async () => {
    const unauth = await fetch(`${baseUrl}/api/admin/mic-test/lines`, { headers: { 'x-no-auth': '1' } });
    expect(unauth.status).toBe(401);

    currentRole = 'technician';
    const techRes = await fetch(`${baseUrl}/api/admin/mic-test/lines`);
    expect(techRes.status).toBe(403);

    currentRole = 'admin';
    const linesRes = await fetch(`${baseUrl}/api/admin/mic-test/lines`);
    expect(linesRes.status).toBe(200);
    const linesBody = await linesRes.json();
    expect(linesBody.lines).toHaveLength(25);
    expect(linesBody.lines.filter((l) => l.set === 'core')).toHaveLength(15);

    const sessRes = await fetch(`${baseUrl}/api/admin/mic-test/sessions`, { method: 'POST' });
    expect(sessRes.status).toBe(201);
    const sessBody = await sessRes.json();
    expect(sessBody.sessionId).toMatch(/^[0-9a-f-]{36}$/);

    // Missing numeric telemetry headers must remain null, not coerce to 0.
    const { parseSafeCaptureMeta } = require('../routes/admin-mic-test');
    expect(parseSafeCaptureMeta({})).toBeNull();
    expect(parseSafeCaptureMeta({ 'x-dictation-audio-ec': '0', 'x-dictation-peak-level': '' })).toMatchObject({
      echoCancellation: false,
      peakLevel: null,
      tapToStartMs: null,
      firstAudioMs: null,
    });
  });
});
