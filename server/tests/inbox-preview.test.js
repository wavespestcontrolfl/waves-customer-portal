jest.mock('../services/sms-media', () => ({
  parseStoredMedia: (value) => JSON.parse(value),
  signMediaForClient: jest.fn(async () => [{ url: 'signed' }]),
}));

const { signMediaForClient } = require('../services/sms-media');
const { wantsInboxRows, inboxRows, logPage } = require('../services/inbox-preview');

const from = '+19415550100';
const to = '+19415550199';
const inbound = {
  id: 'a', from, to, direction: 'inbound', body: 'old private history',
  createdAt: '2026-12-17T09:00:00Z', responseCreatedAt: '2026-12-17T09:00:00Z',
  conversationId: 'conv-a', isRead: false, inboxHandledAt: null,
  senderSpamTagged: true, responseIsAnswer: false, media: [{ key: 'private' }],
  twilioSid: 'sid', readAt: null, officeLike: { id: 'like' }, likeable: true,
};
const outbound = {
  ...inbound, id: 'b', from: to, to: '9415550100', direction: 'outbound',
  body: 'New'.repeat(40), media: [], createdAt: '2026-12-17T10:00:00Z',
};
const other = { ...inbound, id: 'c', from: '+449415550100', body: 'different peer' };

test('only plain office inbox requests may use previews', () => {
  const admin = { techRole: 'admin', query: { page: '1', limit: '500', view: 'inbox' } };
  expect(wantsInboxRows(admin)).toBe(true);
  expect(wantsInboxRows({ ...admin, techRole: 'technician' })).toBe(false);
  for (const key of ['page', 'phone', 'needsResponse', 'search', 'twilioSid', 'customerId', 'direction', 'messageType']) {
    expect(wantsInboxRows({ ...admin, query: { ...admin.query, [key]: '2' } })).toBe(false);
  }
});

test('headers preserve pending and unread metadata without signing or returning history', async () => {
  const sign = jest.fn();
  const rows = await inboxRows([outbound, other, inbound], undefined, sign);
  expect(rows.map((m) => m.id)).toEqual(['b', 'c', 'a']);
  expect(rows[2]).toMatchObject({
    media: [null], inboxPreview: true, isRead: false, inboxHandledAt: null, senderSpamTagged: true,
    conversationId: 'conv-a', responseIsAnswer: false,
  });
  expect(rows[0].previewText).toBe(outbound.body.slice(0, 61));
  expect(rows[1].previewText).toBe('different peer');
  expect(rows[2]).not.toHaveProperty('previewText');
  expect(JSON.stringify(rows)).not.toMatch(/private|twilioSid|officeLike|likeable|"body"/);
  expect(sign).not.toHaveBeenCalled();
});

test('only a visible selected peer gets full messages across number formats', async () => {
  const sign = jest.fn(async (media) => media.map(() => ({ url: 'signed' })));
  const data = [outbound, other, inbound];
  const rows = await inboxRows(data, 'b', sign);
  expect(rows[0]).toEqual(outbound);
  expect(rows[2]).toEqual({ ...inbound, media: [{ url: 'signed' }] });
  expect(rows[1]).not.toHaveProperty('body');
  expect(sign).toHaveBeenCalledTimes(2);
  expect((await inboxRows(data, 'gone', sign)).every((m) => m.inboxPreview)).toBe(true);
  expect(sign).toHaveBeenCalledTimes(2);
});

test('only opted-in admins get previews, with unchanged paging and no signed links', async () => {
  const row = { ...inbound, media: JSON.stringify(inbound.media) };
  const page = { page: 1, limit: 500, hasMore: true, nextPage: 2 };
  const query = { view: 'inbox' };
  const preview = await logPage({ techRole: 'admin', query }, [row], page);
  expect(preview).toEqual({ ...page, inboxRows: [expect.objectContaining({ inboxPreview: true, media: [null] })] });
  expect(signMediaForClient).not.toHaveBeenCalled();
  for (const req of [{ techRole: 'technician', query }, { techRole: 'admin', query: {} }]) {
    const full = await logPage(req, [row], page);
    expect(full).toEqual({ ...page, messages: [{ ...row, media: [{ url: 'signed' }] }] });
  }
  expect(signMediaForClient).toHaveBeenCalledWith(row.media);
});
