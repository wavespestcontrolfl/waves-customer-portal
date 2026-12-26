// The like on an email: the Gmail reaction format, who can get one, and one send per email.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { reactionContent, readReaction, reactionColumns } = require('../services/email/email-reaction');
const gmail = require('../services/email/gmail-client');
const { canLike, withLikes, likeEmail } = require('../services/email/email-like');

const UP = '\u{1F44D}', HEART = '\u2764\uFE0F';
const row = (extra) => ({ id: 'e1', message_id: '<m1@x>', gmail_thread_id: 't1', from_address: 'pat@example.test', from_name: 'Pat', subject: 'Ants',
  to_address: `Waves <${gmail.ownAddress()}>`, cc_address: '', label_ids: ['INBOX'], received_at: '2026-12-23T15:00:00Z', ...extra });
const part = (json, extra) => ({ mimeType: 'text/vnd.google.email-reaction+json', body: { data: Buffer.from(json).toString('base64url') }, ...extra });

describe('the reaction format', () => {
  test('goes out between the text and the HTML', () => {
    const { contentType, body } = reactionContent(UP);
    const boundary = contentType.match(/^multipart\/alternative; boundary="(.+)"$/)[1];
    const parts = body.split(`--${boundary}`).slice(1, -1).map((p) => p.trim().split('\r\n\r\n'));
    expect(parts.map(([head]) => head.match(/Content-Type: ([^;]+)/)[1])).toEqual(['text/plain', 'text/vnd.google.email-reaction+json', 'text/html']);
    expect(JSON.parse(Buffer.from(parts[1][1], 'base64').toString())).toEqual({ version: 1, emoji: UP });
    expect(body.endsWith(`--${boundary}--\r\n`)).toBe(true);
    expect(() => reactionContent('ok')).toThrow();
  });

  test('is read only when it is valid and not an attachment', () => {
    const mail = (p) => ({ mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain' }, p] });
    expect(readReaction(mail(part(JSON.stringify({ version: 1, emoji: HEART }))))).toBe(HEART);
    for (const json of ['{', '{}', 'null', '{"version":2,"emoji":"👍"}', '{"version":1,"emoji":"<b>"}', '{"version":1,"emoji":"👍👍"}']) expect(readReaction(mail(part(json)))).toBeNull();
    const good = part('{"version":1,"emoji":"👍"}');
    expect(readReaction(mail({ ...good, headers: [{ name: 'Content-Disposition', value: 'attachment' }] }))).toBeNull();
    expect(readReaction({ mimeType: 'message/rfc822', parts: [good] })).toBeNull();
    expect(readReaction(undefined)).toBeNull();
  });

  test('a synced reaction names the email it is about, and one without that is an ordinary email', () => {
    const mail = { mimeType: 'multipart/alternative', parts: [part(JSON.stringify({ version: 1, emoji: HEART }))] };
    expect(reactionColumns(mail, ' <m1@x> ')).toEqual({ reaction_emoji: HEART, reaction_to: '<m1@x>' });
    expect(reactionColumns(mail, '')).toBeNull();
    expect(reactionColumns({ mimeType: 'text/plain' }, '<m1@x>')).toBeNull();
  });
});

beforeEach(() => { process.env.GATE_EMAIL_LIKE = 'true'; });
afterAll(() => { delete process.env.GATE_EMAIL_LIKE; });

describe('which emails can get a like', () => {
  test('none while the gate is off', () => {
    delete process.env.GATE_EMAIL_LIKE;
    expect(canLike(row())).toBe(false);
  });
  test('one a person sent to us', () => expect(canLike(row())).toBe(true));
  test.each([
    ['our own', { label_ids: ['SENT'] }], ['spam', { label_ids: ['SPAM'] }], ['from our address', { from_address: 'contact@wavespestcontrol.com' }],
    ['a mailing list', { list_unsubscribe: '<https://x>' }], ['no-reply', { from_address: 'billing.no-reply@x.test' }],
    ['relayed', { reply_to: 'lead@example.test' }], ['an unclear Reply-To', { reply_to_invalid: true }], ['Bcc to us', { to_address: 'other@example.test' }],
    ['over 20 people', { cc_address: Array.from({ length: 20 }, (_, i) => `p${i}@x.test`).join(', ') }],
    ['without a Message-ID', { message_id: null }], ['a reaction', { reaction_emoji: UP }], ['already liked', { office_like: { status: 'sent' } }],
  ])('not %s', (_, extra) => expect(canLike(row(extra))).toBe(false));
});

describe('a conversation', () => {
  test('shows a reaction on its email, and keeps one whose email is missing', () => {
    const shown = withLikes([row({ label_ids: ['SENT'] }), row({ id: 'r1', message_id: '<r1>', reaction_emoji: HEART, reaction_to: '<m1@x>' }),
      row({ id: 'r2', message_id: '<r2>', reaction_emoji: UP, reaction_to: '<gone>' })]);
    expect(shown.map((m) => m.id)).toEqual(['e1', 'r2']);
    expect(shown[0]).toMatchObject({ likeable: false, reactions: [{ id: 'r1', emoji: HEART, name: 'Pat' }] });
  });

  test('our own like, once synced, confirms it and is not listed twice', () => {
    const mine = row({ id: 'r1', message_id: '<r1>', label_ids: ['SENT'], reaction_emoji: UP, reaction_to: '<m1@x>' });
    const [liked] = withLikes([row({ office_like: { status: 'unconfirmed', by_name: 'Sam', at: 'then', token: 'k' } }), mine]);
    expect(liked).toMatchObject({ likeable: false, reactions: [], office_like: { by: 'Sam', at: 'then', status: 'sent' } });
    expect(liked.office_like).not.toHaveProperty('token');
    expect(withLikes([row(), mine])[0]).toMatchObject({ likeable: false, office_like: { status: 'sent' } });
  });
});

describe('sending a like', () => {
  let saved, send;
  const db = () => {
    const query = { where: () => query, whereNull: () => { query.free = true; return query; }, whereRaw: () => query, first: async () => (saved ? { ...saved } : undefined),
      update: async (patch) => { if (query.free && saved.office_like) return 0; saved.office_like = patch.office_like && JSON.parse(patch.office_like); return 1; } };
    return query;
  };
  beforeEach(() => { saved = row(); send = jest.spyOn(gmail, 'sendMessage').mockResolvedValue({ id: 'g' }); });
  afterEach(() => jest.restoreAllMocks());

  test('answers the sender alone, in the conversation, and two taps send one', async () => {
    const answers = await Promise.all([likeEmail(db, 'e1', { name: 'Sam' }), likeEmail(db, 'e1')]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(send.mock.calls).toEqual([['pat@example.test', 'Re: Ants', '', 't1', '<m1@x>', { reaction: UP }]]);
    expect(saved.office_like).toMatchObject({ status: 'sent', by_name: 'Sam' });
  });

  test('a refused send leaves no like, so it can be tried again', async () => {
    send.mockRejectedValueOnce(new Error('private provider detail'));
    expect(await likeEmail(db, 'e1')).toEqual({ status: 502, json: { error: 'The like was not sent. Try again.' } });
    expect((await likeEmail(db, 'e1')).status).toBe(200);
  });

  test('an unclear send keeps the like and says so', async () => {
    send.mockRejectedValueOnce(Object.assign(new Error('timeout'), { providerOutcome: { outcomeUnknown: true } }));
    expect((await likeEmail(db, 'e1')).json.office_like.status).toBe('unconfirmed');
    expect((await likeEmail(db, 'e1')).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('an email that cannot get one, or is not there, sends nothing', async () => {
    saved.list_unsubscribe = '<https://x>';
    expect((await likeEmail(db, 'e1')).status).toBe(409);
    saved = row();
    delete process.env.GATE_EMAIL_LIKE;
    expect((await likeEmail(db, 'e1')).status).toBe(409);
    saved = null;
    expect((await likeEmail(db, 'e1')).status).toBe(404);
    expect(send).not.toHaveBeenCalled();
  });
});
