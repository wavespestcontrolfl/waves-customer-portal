const {
  PILOT_PREFIX, savePilotClip, savePilotEdit, listPilotObjects, loadPilotAudio, loadPilotJson, deleteExpiredPilotClips,
} = require('../services/dictation-pilot-storage');

const CLIP = '11111111-1111-4111-8111-111111111111';
const CARD = '4111 1111 1111 1111';

function fakeS3() {
  const store = new Map();
  return {
    store,
    async send(cmd) {
      const { Key, Prefix, Delete } = cmd.input;
      switch (cmd.constructor.name) {
        case 'PutObjectCommand': store.set(Key, { ...cmd.input, LastModified: new Date() }); return {};
        case 'GetObjectCommand': return { Body: store.get(Key).Body };
        case 'ListObjectsV2Command':
          return { Contents: [...store].filter(([k]) => k.startsWith(Prefix)).map(([k, v]) => ({ Key: k, LastModified: v.LastModified })) };
        case 'DeleteObjectsCommand': for (const o of Delete.Objects) store.delete(o.Key); return {};
        default: throw new Error('unexpected command');
      }
    },
  };
}

const clip = (over = {}) => ({
  clipId: CLIP, buffer: Buffer.from('audio'), mimeType: 'audio/webm', ext: 'webm', durationSeconds: 6, surface: 'staff_mic',
  channel: 'sms', heard: 'hi there', formattedText: 'Hi there', etDate: '2026-12-22', ...over,
});
const edit = (over = {}) => ({
  clipIds: [CLIP], surface: 'sms', action: 'submitted', editPairs: [{ before: 'a', after: 'b' }], finalText: 'b', etDate: '2026-12-22', ...over,
});

describe('dictation pilot storage', () => {
  let s3;
  let deps;
  beforeEach(() => { s3 = fakeS3(); deps = { s3, bucket: 'private-test' }; });

  test('a clip is saved encrypted under its ET date, and reads back', async () => {
    const meta = await savePilotClip(clip(), deps);
    expect([...s3.store.keys()].sort()).toEqual([`${PILOT_PREFIX}2026-12-22/${CLIP}.json`, `${PILOT_PREFIX}2026-12-22/${CLIP}.webm`]);
    for (const put of s3.store.values()) expect(put).toMatchObject({ ServerSideEncryption: 'AES256', CacheControl: 'no-store' });
    expect((await loadPilotAudio(meta.audioKey, deps)).toString()).toBe('audio');
    expect(await loadPilotJson(`${PILOT_PREFIX}2026-12-22/${CLIP}.json`, deps)).toMatchObject({ heard: 'hi there', formattedText: 'Hi there' });
  });

  test('a clip that spoke a card number keeps neither the number nor the recording', async () => {
    const meta = await savePilotClip(clip({ heard: `card is ${CARD}`, formattedText: `Card is ${CARD}` }), deps);
    expect(meta).toMatchObject({ audioKey: null, audioWithheld: 'card_number' });
    expect(s3.store.size).toBe(1);
    expect([...s3.store.values()][0].Body.toString()).not.toMatch(/4111 1111/);
  });

  test.each([
    ['nonbreaking hyphens', '\u2011'], ['en dashes', '\u2013'], ['minus signs', '\u2212'], ['nonbreaking spaces', '\u00a0'], ['zero-width spaces', '\u200b'],
  ])('a card number split by %s is caught in clips and edits', async (_name, sep) => {
    const words = `card ${CARD.replace(/ /g, sep)}`;
    const meta = await savePilotClip(clip({ heard: words, formattedText: 'ok' }), deps);
    const saved = await savePilotEdit(edit({ finalText: words }), deps);
    expect(meta).toMatchObject({ audioKey: null, audioWithheld: 'card_number' });
    for (const text of [meta.heard, saved.finalText]) expect(text.replace(/\D/g, '')).not.toContain('41111111');
  });

  test.each([
    ['a word in the middle', 'four one one one one one one one then one one one one one one one one'],
    ['digit groups and words', 'four one one one and 1111 then 1111 and after that 1111'],
    ['a security code after other words', 'the security code on the back she said is 123'],
    ['the code on the back of the card', 'on the back of the card it says seven three one'],
    ['a code named only by its place', 'the three digits on the back are 123'],
    ['a spelled-out CVV', 'The C V V on the back is 123'], ['a hyphenated CVV', 'The C\u2011V\u2011V is 123'],
    ['a repeated-digit code', 'the CVV is triple five'], ['a code said as a time', 'the security code is nine thirty'],
    ['a code written as a time', 'the security code is 9:30'], ['a code written as an amount', 'the security code on the back is 1,234'],
    ['groups of three', '411 111 and 111 111 then 111 1'],
    ['number pairs', '41 11 11 11 um 11 11 11 11'],
    ['pairs said as words', 'forty one eleven eleven eleven eleven eleven eleven eleven'],
    ['part of a number beside card talk', 'her visa starts 4111 and then 11 and then 1111'],
  ])('a card readback with %s drops the whole text and the recording', async (_name, words) => {
    const meta = await savePilotClip(clip({ heard: words, formattedText: 'ok' }), deps);
    expect(meta).toMatchObject({ audioKey: null, audioWithheld: 'card_number', heard: '[removed: possible card number]' });
    expect((await savePilotEdit(edit({ finalText: words }), deps)).finalText).toBe('[removed: possible card number]');
  });

  test.each(['five fifty five oh one hundred', 'five five five twelve thirty', '4111 1111', 'four one one one um one one one one', '41 11 and 11 11'])('half a card number or a phone said in pairs (%s) drops the text and the recording', async (words) => {
    const meta = await savePilotClip(clip({ heard: words, formattedText: 'ok' }), deps);
    expect(meta.audioKey).toBeNull();
    expect(meta.heard).not.toMatch(/\d|\bone\b/);
    expect((await savePilotEdit(edit({ finalText: words }), deps)).finalText).toBe(meta.heard);
  });

  test('card numbers are scrubbed from every edit field', async () => {
    await savePilotEdit(edit({ editPairs: [{ before: `x ${CARD}`, after: `y ${CARD}` }], finalText: `z ${CARD}` }), deps);
    expect([...s3.store.values()][0]).toMatchObject({ ServerSideEncryption: 'AES256' });
    expect([...s3.store.values()][0].Body.toString()).not.toMatch(/4111 1111/);
  });

  test('phone numbers, emails and private links are taken out of clips and edits; ordinary numbers stay', async () => {
    const words = 'Pay https://portal.wavespestcontrol.com/l/Ab12 or call 941-555-0100 or a@example.com, gate code 7731, 6 ounces';
    await savePilotClip(clip({ heard: words, formattedText: words }), deps);
    await savePilotEdit(edit({ editPairs: [{ before: words, after: words }], finalText: words }), deps);
    const saved = [...s3.store].filter(([k]) => k.endsWith('.json')).map(([, v]) => v.Body.toString());
    expect(saved).toHaveLength(2);
    for (const body of saved) {
      expect(body).not.toMatch(/Ab12|555-0100|a@example/);
      expect(body).toMatch(/gate code 7731, 6 ounces/);
    }
  });

  test.each([
    ['a phone number', 'call 941-555-0100'], ['a number with slashes', 'call 941/555/0100'], ['a number read with pauses', 'call 941, 555, 0100'], ['a local number', 'call 555-0100'], ['a local number run together', 'call 5550100'], ['a local number with a pause', 'call 555, 0100'],
    ['a mixed local number', 'call five five five 0100'], ['fillers inside a number', 'call five five five um 0100'], ['the other mix', 'call 555 zero one zero zero'], ['spoken digits', 'call nine four one five five five oh one oh oh'], ['a spoken email', 'write jane at example dot com'], ['a half-spoken email', 'write jane at example.com'], ['a spoken dot co email', 'write jane at example dot co'], ['another email ending', 'write jane at example.io'], ['a spoken email with a space after the dot', 'write jane at example. com'], ['an email with a space after the dot', 'write jane@example. com'], ['an email with spaces', 'write jane @ example.com'],
    ['a private link', 'pay portal.wavespestcontrol.com/l/Ab12'],
  ])('%s is taken out of the words and keeps the recording out', async (_name, words) => {
    const meta = await savePilotClip(clip({ heard: words, formattedText: 'ok' }), deps);
    expect(meta).toMatchObject({ audioKey: null, audioWithheld: 'contact_or_link' });
    expect(meta.heard).toMatch(/\[(?:redacted-phone|redacted-email|private link removed)\]$/);
    expect(s3.store.size).toBe(1);
    expect((await savePilotEdit(edit({ finalText: words }), deps)).finalText).toBe(meta.heard);
  });

  test('a local number is taken out when other numbers follow it', async () => {
    expect((await savePilotEdit(edit({ finalText: 'call 555-0100, 2 pm' }), deps)).finalText).toBe('call [redacted-phone], 2 pm');
  });

  test.each([
    ['Used 6 ounces of Talstar on 12/22/2026 at 2:30, 1,200 square feet, two or three spots, gate code 7731, or one two three'],
    ['Treated 3,500 sq ft with 24 oz in 12 gallons, front 2500 back 3100 side 1200, 3 spots'],
    ['the card on file is fine, see you tomorrow'],
  ])('ordinary words with numbers keep their text and audio: %s', async (words) => {
    expect(await savePilotClip(clip({ heard: words, formattedText: words }), deps)).toMatchObject({ heard: words, formattedText: words, audioWithheld: null });
  });

  test.each([
    ['clip id', { clipId: '../secret' }], ['extension', { ext: 'exe' }], ['audio', { buffer: Buffer.alloc(0) }], ['date', { etDate: '../x' }],
  ])('refuses a clip with a bad %s', async (_name, over) => {
    await expect(savePilotClip(clip(over), deps)).rejects.toThrow();
    expect(s3.store.size).toBe(0);
  });

  test.each([
    ['no clips', { clipIds: [] }], ['51 clips', { clipIds: Array(51).fill(CLIP) }], ['a non-UUID clip', { clipIds: ['x'] }],
    ['surface', { surface: 'email' }], ['action', { action: 'sent' }], ['21 pairs', { editPairs: Array(21).fill({ before: 'a', after: 'b' }) }],
    ['a pair without text', { editPairs: [{ before: 'a' }] }], ['long text', { finalText: 'x'.repeat(20001) }],
  ])('refuses an edit with %s', async (_name, over) => {
    await expect(savePilotEdit(edit(over), deps)).rejects.toMatchObject({ statusCode: 400 });
    expect(s3.store.size).toBe(0);
  });

  test('lists only the asked dates and refuses keys outside the pilot folder', async () => {
    await savePilotEdit(edit({ etDate: '2026-12-22' }), deps);
    await savePilotEdit(edit({ etDate: '2026-12-24' }), deps);
    expect(await listPilotObjects({ sinceEtDate: '2026-12-23', untilEtDate: '2026-12-29' }, deps)).toHaveLength(1);
    await expect(loadPilotAudio('service-photos/a.jpg', deps)).rejects.toThrow(/Invalid/);
    await expect(loadPilotAudio(`${PILOT_PREFIX}2026-12-22/../../x.json`, deps)).rejects.toThrow(/Invalid/);
  });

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
