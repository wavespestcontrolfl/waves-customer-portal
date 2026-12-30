/**
 * Reply-To capture (codex round 18 on #3021): relayed mail (contact forms,
 * ticketing) carries the actionable recipient in Reply-To while From is a
 * provider no-reply mailbox. The header is attacker-typed — only a single
 * plain mailbox survives parsing; anything else stays null and replies fall
 * back to From.
 */

jest.mock('googleapis', () => ({ google: {} }));

const { parseMessage } = require('../services/email/gmail-client');
const { expectCpuUnder } = require('./helpers/cpu-cost');

const msgWith = (replyTo) => ({
  id: 'g1',
  threadId: 't1',
  internalDate: '1753704000000',
  labelIds: ['INBOX'],
  payload: {
    headers: [
      { name: 'From', value: 'Forms Relay <no-reply@relay.example>' },
      { name: 'Subject', value: 'New inquiry' },
      ...(replyTo ? [{ name: 'Reply-To', value: replyTo }] : []),
    ],
  },
});

describe('parseMessage Reply-To validation', () => {
  test('captures a bare mailbox', () => {
    expect(parseMessage(msgWith('customer@customer.example')).reply_to).toBe('customer@customer.example');
  });

  test('captures the mailbox out of a display-name form', () => {
    expect(parseMessage(msgWith('Jane Customer <jane@customer.example>')).reply_to).toBe('jane@customer.example');
  });

  test('rejects multi-recipient lists (header smuggling)', () => {
    expect(parseMessage(msgWith('a@x.example, b@y.example')).reply_to).toBeNull();
    // Angle-bracketed lists must be rejected WHOLE — extracting the first
    // mailbox would silently drop the ticketing/audit recipient.
    expect(parseMessage(msgWith('Customer <customer@x.example>, Ticketing <support@y.example>')).reply_to).toBeNull();
  });

  test('a quoted display-name comma is not a list separator', () => {
    expect(parseMessage(msgWith('"Doe, Jane" <jane@customer.example>')).reply_to).toBe('jane@customer.example');
  });

  test('preserves valid Reply-To mailboxes with RFC 5322 comments and rejects unclosed comments', () => {
    const withTrailingComment = parseMessage(msgWith('Support <case@example.test> (ticket desk)'));
    expect(withTrailingComment.reply_to).toBe('case@example.test');
    expect(withTrailingComment.reply_to_invalid).toBe(false);

    const bareWithComment = parseMessage(msgWith('case@example.test (Jane)'));
    expect(bareWithComment.reply_to).toBe('case@example.test');
    expect(bareWithComment.reply_to_invalid).toBe(false);

    const unclosed = parseMessage(msgWith('Support <case@example.test> (unclosed'));
    expect(unclosed.reply_to).toBeNull();
    expect(unclosed.reply_to_invalid).toBe(true);

    // Quoted local parts (both bare and angle-bracketed) are preserved rather than stripped.
    const quotedBare = parseMessage(msgWith('"support"@example.test'));
    expect(quotedBare.reply_to).toBe('"support"@example.test');
    expect(quotedBare.reply_to_invalid).toBe(false);

    const quotedAngle = parseMessage(msgWith('Support <"billing,desk"@example.test> (ticket desk)'));
    expect(quotedAngle.reply_to).toBe('"billing,desk"@example.test');
    expect(quotedAngle.reply_to_invalid).toBe(false);

    // Linear-time guard: adversarial dotted domain must reject quickly without ReDoS backtracking.
    expectCpuUnder(100, () => {
      const evilDotted = parseMessage(msgWith(`a@${'a.'.repeat(500)}!`));
      expect(evilDotted.reply_to).toBeNull();
      expect(evilDotted.reply_to_invalid).toBe(true);
    });
  });

  test('rejects non-mailbox junk and stays null when absent', () => {
    expect(parseMessage(msgWith('not an address')).reply_to).toBeNull();
    expect(parseMessage(msgWith(null)).reply_to).toBeNull();
  });

  test('marks malformed, multi-recipient, and duplicate Reply-To headers with reply_to_invalid=true while leaving valid/absent false', () => {
    expect(parseMessage(msgWith('customer@customer.example')).reply_to_invalid).toBe(false);
    expect(parseMessage(msgWith('"Doe, Jane" <jane@customer.example>')).reply_to_invalid).toBe(false);
    expect(parseMessage(msgWith(null)).reply_to_invalid).toBe(false);

    for (const bad of [
      'a@x.example, b@y.example',
      'Customer <customer@x.example>, Ticketing <support@y.example>',
      '<a@x.example> <b@y.example>',
      '<a@x.example> trailing-garbage',
      'evil@x.example <a@x.example>',
      '"unclosed <a@x.example>',
      'billing..desk@example.test',
      '.desk@example.test',
      'desk.@example.test',
      'not an address',
      '   ',
    ]) {
      const parsed = parseMessage(msgWith(bad));
      expect(parsed.reply_to).toBeNull();
      expect(parsed.reply_to_invalid).toBe(true);
    }

    // Blank header and duplicate headers (including blank + valid) must also mark reply_to_invalid=true.
    for (const extraHeaders of [
      [{ name: 'Reply-To', value: '' }],
      [{ name: 'Reply-To', value: '' }, { name: 'Reply-To', value: 'customer@x.example' }],
      [{ name: 'Reply-To', value: 'customer@x.example' }, { name: 'Reply-To', value: 'attacker@evil.example' }],
    ]) {
      const dupMsg = {
        ...msgWith(null),
        payload: { headers: [{ name: 'From', value: 'customer@x.example' }, ...extraHeaders] },
      };
      const dupParsed = parseMessage(dupMsg);
      expect(dupParsed.reply_to).toBeNull();
      expect(dupParsed.reply_to_invalid).toBe(true);
    }

    // Resync clearing: when older sync saved a stale reply_to from duplicate headers, resync clears reply_to to null.
    // Insert helper preserves null (unverified) when a caller omits reply_to_invalid.
    const { replyToInvalidOnInsert, resolveReplyToFields } = require('../services/email/email-sync');
    expect(replyToInvalidOnInsert({})).toBeNull();
    expect(replyToInvalidOnInsert({ reply_to_invalid: false })).toBe(false);
    expect(replyToInvalidOnInsert({ reply_to_invalid: true })).toBe(true);
    expect(resolveReplyToFields(
      { reply_to: 'stale@attacker.example', reply_to_invalid: null },
      { reply_to: null, reply_to_invalid: true },
    )).toEqual({ reply_to: null, reply_to_invalid: true });
    expect(resolveReplyToFields(
      { reply_to: null, reply_to_invalid: null },
      { reply_to: 'customer@x.example', reply_to_invalid: false },
    )).toEqual({ reply_to: 'customer@x.example', reply_to_invalid: false });
  });

  test('createDraft accepts quoted single mailboxes parsed from Reply-To and still rejects multi-recipient lists', async () => {
    const mockCreate = jest.fn(async (params) => ({ data: { id: 'draft-1', params } }));
    jest.resetModules();
    jest.doMock('googleapis', () => ({
      google: {
        auth: { OAuth2: jest.fn(() => ({ setCredentials: jest.fn(), on: jest.fn() })) },
        gmail: jest.fn(() => ({ users: { drafts: { create: mockCreate } } })),
      },
    }));
    jest.doMock('../models/db', () => jest.fn(() => ({
      first: async () => ({ access_token: 'tok', refresh_token: 'ref', token_expiry: new Date(Date.now() + 3600_000).toISOString() }),
    })));
    const { parseMessage: parseFresh, createDraft } = require('../services/email/gmail-client');
    const parsed = parseFresh(msgWith('Support <"billing,desk"@example.test> (ticket desk)'));
    expect(parsed.reply_to).toBe('"billing,desk"@example.test');
    const draft = await createDraft(parsed.reply_to, 'Re: Inquiry', '<p>Hi</p>', 't1', '<msg-1@example.test>');
    expect(draft.id).toBe('draft-1');
    const rawMime = Buffer.from(mockCreate.mock.calls[0][0].requestBody.message.raw, 'base64url').toString('utf8');
    expect(rawMime).toContain('To: "billing,desk"@example.test\r\n');

    await expect(
      createDraft('victim@x.example, attacker@y.example', 'Re: Inquiry', '<p>Hi</p>'),
    ).rejects.toThrow('Draft recipient must be a single plain mailbox address');
  });
});

describe('parseMessage Cc/Bcc capture', () => {
  const withHeaders = (extra) => ({ ...msgWith(null), payload: { headers: [
    { name: 'From', value: 'Office <office@example.invalid>' }, { name: 'To', value: 'a@x.example' }, ...extra] } });

  test('captures the raw Cc and Bcc header values', () => {
    const parsed = parseMessage(withHeaders([{ name: 'Cc', value: 'B <b@x.example>' }, { name: 'Bcc', value: 'c@x.example, d@x.example' }]));
    expect(parsed.cc_address).toBe('B <b@x.example>');
    expect(parsed.bcc_address).toBe('c@x.example, d@x.example');
  });

  test("absent headers are '' (captured, none) — never null", () => {
    const parsed = parseMessage(withHeaders([]));
    expect(parsed.cc_address).toBe('');
    expect(parsed.bcc_address).toBe('');
  });
});
