const { PILOT_PREFIX, deleteExpiredPilotClips } = require('../services/dictation-pilot-storage');

function fakeS3() {
  const store = new Map();
  return {
    store,
    async send(cmd) {
      const { Prefix, Delete } = cmd.input;
      switch (cmd.constructor.name) {
        case 'ListObjectsV2Command':
          return { Contents: [...store].filter(([k]) => k.startsWith(Prefix)).map(([k, v]) => ({ Key: k, LastModified: v.LastModified })) };
        case 'DeleteObjectsCommand': for (const o of Delete.Objects) store.delete(o.Key); return {};
        default: throw new Error('unexpected command');
      }
    },
  };
}

describe('dictation pilot storage', () => {
  let s3;
  let deps;
  beforeEach(() => { s3 = fakeS3(); deps = { s3, bucket: 'private-test' }; });

  test('deletes 12 hours before the 7-day limit so failed hourly runs can recover inside it, and fails loudly when S3 refuses', async () => {
    const now = new Date('2026-12-30T14:15:00Z');
    const add = (key, LastModified) => s3.store.set(`${PILOT_PREFIX}${key}`, { LastModified: new Date(LastModified) });
    add('2026-12-22/old-path.json', '2026-12-30T00:00:00Z');
    add('2026-12-24/old-write.json', '2026-12-24T02:00:00Z');
    add('2026-12-24/fresh.json', '2026-12-24T03:00:00Z');
    s3.store.set('dictation-score-test/other.json', { LastModified: new Date('2026-01-01T00:00:00Z') });
    expect(await deleteExpiredPilotClips({ now, dryRun: true }, deps)).toEqual({ scanned: 3, expired: 2, deleted: 0 });
    expect(s3.store.size).toBe(4);
    expect(await deleteExpiredPilotClips({ now }, deps)).toEqual({ scanned: 3, expired: 2, deleted: 2 });
    expect([...s3.store.keys()]).toEqual([`${PILOT_PREFIX}2026-12-24/fresh.json`, 'dictation-score-test/other.json']);

    const refusing = { send: async (cmd) => (cmd.constructor.name === 'ListObjectsV2Command'
      ? { Contents: [{ Key: `${PILOT_PREFIX}2026-12-01/a.json`, LastModified: now }] } : { Errors: [{ Code: 'AccessDenied' }] }) };
    await expect(deleteExpiredPilotClips({ now }, { s3: refusing, bucket: 'b' })).rejects.toThrow(/Failed to delete/);
  });
});
