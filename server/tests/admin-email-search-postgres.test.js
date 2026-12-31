// CI's DB-gated pass runs this against PostgreSQL in a throwaway schema.
//
// The Email list: one search covers the text, both address lines and the label, so
// staff need no label filter. Archived lists what was put away; sent, spam and trashed
// mail is archived too and only a search shows it. A draft nobody sent shows nowhere.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  Object.defineProperty(proxy, 'fn', { get: () => mockConn.fn });
  return proxy;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => next(),
  requireAdmin: (req, res, next) => next(),
}));
const mockModifyLabels = jest.fn();
jest.mock('../services/email/gmail-client', () => ({ modifyLabels: (...args) => mockModifyLabels(...args) }));
jest.mock('../services/email/email-sync', () => ({ syncEmails: jest.fn() }));
jest.mock('../services/email/email-classifier', () => ({ classifyEmail: jest.fn() }));
jest.mock('../services/email/email-actions', () => ({ executeAutoAction: jest.fn() }));
jest.mock('../services/email/spam-blocker', () => ({ unblockSender: jest.fn(), manualBlockSender: jest.fn() }));
jest.mock('../services/staff-oauth-state', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const express = require('express');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('Email list on PostgreSQL', () => {
  let database;
  let server;
  const schema = `email_search_${randomUUID().replaceAll('-', '')}`;
  const read = async (params) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/email/inbox?${new URLSearchParams(params)}`);
    expect(res.status).toBe(200);
    return res.json();
  };
  const list = async (params) => {
    const body = await read(params);
    expect(body.total).toBe(body.emails.length);
    return body.emails.map((email) => email.gmail_id).sort();
  };

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    await database.schema.createTable('emails', (t) => {
      t.uuid('id').primary().defaultTo(database.raw('gen_random_uuid()'));
      ['gmail_id', 'gmail_thread_id', 'from_address', 'from_name', 'reply_to', 'subject', 'snippet', 'classification', 'auto_action', 'draft_gmail_id'].forEach((name) => t.string(name));
      ['to_address', 'cc_address', 'bcc_address', 'body_text', 'body_html', 'draft_office_note'].forEach((name) => t.text(name));
      ['has_attachments', 'is_read', 'is_starred', 'is_archived'].forEach((name) => t.boolean(name).defaultTo(false));
      ['extracted_data', 'label_ids'].forEach((name) => t.jsonb(name));
      ['customer_id', 'expense_id'].forEach((name) => t.uuid(name));
      t.timestamp('received_at', { useTz: true }).defaultTo(database.fn.now());
      t.timestamp('draft_claimed_at', { useTz: true }).defaultTo(database.fn.now());
    });
    await require('../models/migrations/20261229200000_emails_snoozed_until').up(database);
    await require('../models/migrations/20261229210000_emails_no_reply_dismissed').up(database);
    await database.schema.createTable('email_attachments', (t) => { t.uuid('email_id'); t.text('filename'); t.timestamp('created_at', { useTz: true }).defaultTo(database.fn.now()); });
    await database.schema.createTable('scheduled_emails', (t) => { t.uuid('reply_email_id'); t.string('status'); });
    mockConn = database;
    const mail = (gmailId, over = {}) => ({ gmail_id: gmailId, from_name: 'Pat Sample', from_address: 'pat@example.invalid', subject: 'Hello', snippet: 'Short', ...over });
    await database('emails').insert([
      mail('body', { body_text: 'Please check the palmetto hedge by the gate' }),
      mail('recipient', { to_address: 'office-two@example.invalid', cc_address: 'sam@example.invalid', draft_gmail_id: 'r-1' }),
      mail('lead', { classification: 'lead_inquiry' }),
      mail('invoice', { classification: 'vendor_invoice' }),
      mail('hold', { auto_action: 'spam_quarantined', is_archived: true }),
      mail('hold-unfinished', { auto_action: 'spam_quarantine_ambiguous', is_archived: true }),
      mail('put-away', { is_archived: true }),
      mail('put-away-auto', { is_archived: true, auto_action: 'newsletter_archived' }),
      mail('short-word', { body_text: 'We are going to rake by noon' }),
      mail('sent', { is_archived: true, label_ids: JSON.stringify(['SENT']), gmail_thread_id: 'thread-1', body_text: 'Sent words about palmetto' }),
      mail('draft', { is_archived: true, label_ids: JSON.stringify(['DRAFT']), gmail_thread_id: 'thread-1', body_text: 'Draft words about palmetto' }),
      mail('draft-sent', { is_archived: true, label_ids: JSON.stringify(['DRAFT', 'SENT']) }),
      mail('html', { body_html: '<html><head><STYLE type="text/css"><!-- p > b { margin: 0 } --></style></head><body><a href="https://shop.example.invalid/track">Your <b>bromeliad</b> order</a><style>.x{}</style> shipped, kit 4.50 (new)</body></html>' }),
      mail('html-other', { body_html: '<p>Batch 4x50</p>Regards from the hibiscus club' }),
      mail('html-sent', { is_archived: true, label_ids: JSON.stringify(['SENT']), body_html: 'We moved the bromeliad bed.<br>See you Friday<div><br></div><div dir="ltr" class="gmail_signature">Example sender</div>' }),
      mail('own-form', { is_archived: true, label_ids: JSON.stringify(['SENT']), from_address: 'desk@example.invalid', to_address: 'Example Desk <Desk@example.invalid>' }),
      mail('sent-to-other', { is_archived: true, label_ids: JSON.stringify(['SENT']), from_address: 'desk@example.invalid', to_address: 'Lee Sample <frontdesk@example.invalid>' }),
      mail('html-put-away', { is_archived: true, body_html: '<div>Old bromeliad offer</div>' }),
      mail('spam', { is_archived: true, label_ids: JSON.stringify(['SPAM']) }),
      mail('trashed', { is_archived: true, label_ids: JSON.stringify(['TRASH', 'IMPORTANT']) }),
    ]);
    const app = express();
    app.use(express.json());
    app.use('/email', require('../routes/admin-email'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  test.each([
    ['words from the middle of the mail', 'palmetto gate', ['body']],
    ['the address it was sent to', 'office-two', ['recipient']],
    ['a label', 'invoice', ['invoice']],
    ['a label in the plural', 'Leads', ['lead']],
    ['part of a label word, which is not a label', 'invo', []],
    ['a word of two letters', 'rake by', ['short-word']],
    ['a percent sign, as plain text', '100%', []],
    ['words of mail that has only HTML', 'bromeliad shipped', ['html']],
    ['a dot in such mail as a plain dot', '4.50', ['html']],
    ['the last words of such mail, with no tag behind them', 'hibiscus', ['html-other']],
    ['no style rule of such mail', 'margin', []],
    ['no link address of such mail', 'shop.example.invalid', []],
  ])('search finds %s', async (_label, search, found) => {
    expect(await list({ search })).toEqual(found);
  });

  test('a row says who was copied, for Reply all', async () => {
    expect((await read({ search: 'office-two' })).emails).toEqual([expect.objectContaining({ gmail_id: 'recipient', cc_address: 'sam@example.invalid' })]);
  });

  test('a row, and the email it opens, says whether an agent draft waits', async () => {
    const [waiting] = (await read({ search: 'office-two' })).emails, [none] = (await read({ search: 'palmetto' })).emails;
    expect([waiting.draft_ready, none.draft_ready]).toEqual([true, false]);
    await database('emails').where('id', waiting.id).update({ is_read: true });
    expect(await (await fetch(`http://127.0.0.1:${server.address().port}/email/message/${waiting.id}`)).json()).toMatchObject({ gmail_id: 'recipient', draft_ready: true });
  });

  test('Archived lists mail that was put away, and a search there finds sent mail too', async () => {
    expect(await list({ is_archived: 'true' })).toEqual(['hold', 'hold-unfinished', 'html-put-away', 'own-form', 'put-away', 'put-away-auto']);
    expect(await list({ is_archived: 'true', search: 'palmetto' })).toEqual(['sent']);
    // Spaces alone are no search, so sent, spam and trashed mail stays out.
    expect(await list({ is_archived: 'true', search: ' \u200b ' })).toEqual(await list({ is_archived: 'true' }));
  });

  // Reading the HTML of the whole archive takes far too long; old HTML-only mail is found by people, subject and first words.
  test('a search in Archived reads the HTML of our own replies only', async () => {
    expect(await list({ is_archived: 'true', search: 'bromeliad' })).toEqual(['html-sent']);
  });

  test('every page carries the whole count, also one past the last', async () => {
    const first = await read({ limit: 2 });
    expect([first.emails.length, first.total]).toEqual([2, 7]);
    expect(Object.keys(first.emails[0])).not.toContain('total');
    expect(await read({ limit: 2, page: 9 })).toMatchObject({ emails: [], total: 7 });
    expect(await read({ search: 'nothing has this word' })).toMatchObject({ emails: [], total: 0 });
  });

  test('a conversation shows what was sent, and never an unsent draft', async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/email/thread/thread-1`);
    expect((await res.json()).thread.map((email) => email.gmail_id)).toEqual(['sent']);
  });

  test('a saved link to a draft opens nothing, and a sent mail says that it is ours', async () => {
    const open = async (gmailId) => {
      const { id } = await database('emails').where('gmail_id', gmailId).update({ is_read: true }, ['id']).then(([row]) => row);
      return (await fetch(`http://127.0.0.1:${server.address().port}/email/message/${id}`)).status;
    };
    expect(await open('draft')).toBe(404);
    expect(await open('sent')).toBe(200);
    expect(await open('draft-sent')).toBe(200);
    expect((await read({ is_archived: 'true', search: 'palmetto' })).emails[0].label_ids).toEqual(['SENT']);
  });

  test('Spam Hold lists mail whose hold did not finish', async () => {
    expect(await list({ category: 'quarantine' })).toEqual(['hold', 'hold-unfinished']);
  });

  test('each row names its files, and only its own', async () => {
    const [mail, other] = await database('emails').insert([
      { gmail_id: 'files-two', subject: 'zebrafiles', has_attachments: true },
      { gmail_id: 'files-none', subject: 'zebrafiles', has_attachments: false },
    ]).returning('id');
    await database('email_attachments').insert([
      { email_id: mail.id, filename: 'b.pdf', created_at: '2026-01-01T00:00:00Z' },
      { email_id: mail.id, filename: 'a.pdf', created_at: '2026-01-02T00:00:00Z' },
      { email_id: mail.id, filename: null },
    ]);
    const { emails } = await read({ search: 'zebrafiles' });
    const names = Object.fromEntries(emails.map((email) => [email.id, email.attachment_names]));
    expect(names).toEqual({ [mail.id]: ['b.pdf', 'a.pdf'], [other.id]: [] });
  });

  test('a search reads all mail but spam, trash and held mail, newest first; "unread" stays in the inbox', async () => {
    const mail = (gmailId, day, over = {}) => ({ gmail_id: gmailId, subject: 'zebraall', from_name: 'Lee Sample', from_address: 'lee@example.invalid', received_at: `2026-11-${day}T15:00:00Z`, ...over });
    const labels = (...names) => ({ is_archived: true, label_ids: JSON.stringify(names) });
    const rows = await database('emails').insert([
      mail('a-inbox', 10), mail('a-put-away', 12, { is_archived: true }), mail('a-sent', 14, labels('SENT')),
      mail('a-spam', 15, labels('SPAM')), mail('a-trash', 16, labels('TRASH')), mail('a-held', 17, { is_archived: true, auto_action: 'spam_quarantined' }),
      // Trashed here, and Gmail's TRASH label is not read back yet.
      ...['blocked_sender_trashed', 'spam_trashed_block_pending', 'spam_trashed_after_quarantine'].map((action, at) => mail(`a-swept-${at}`, 18, { is_archived: true, auto_action: action })),
    ]).returning('id');
    const order = async (search) => (await read({ search })).emails.map((email) => email.gmail_id);
    expect(await order('zebraall')).toEqual(['a-sent', 'a-put-away', 'a-inbox']);
    expect(await order('zebraall unread')).toEqual(['a-inbox']);
    expect(await order('zebraall sent')).toEqual(['a-sent']);
    expect(await order('archived subject:zebraall 11/14/2026')).toEqual(['a-sent']);
    await database('emails').whereIn('id', rows.map((row) => row.id)).del();
  });

  test('who, which file and when are understood as typed', async () => {
    const mail = (gmailId, receivedAt, over = {}) => ({ gmail_id: gmailId, from_name: 'Pat Sample', from_address: 'pat@example.invalid', subject: 'zebrawho', received_at: receivedAt, ...over });
    const rows = await database('emails').insert([
      mail('q-richard', '2026-11-10T15:00:00Z', { from_name: 'Richard Sample', from_address: 'rs@example.invalid' }),
      // Our own website form: the customer is the reply-to.
      mail('q-form', '2026-11-11T15:00:00Z', { from_address: 'office@example.invalid', reply_to: 'richard.two@example.invalid' }),
      mail('q-about', '2026-11-12T15:00:00Z', { body_text: 'Richard called', cc_address: 'dana@example.invalid', to_address: 'kim@example.invalid' }),
      mail('q-file', '2026-11-13T15:00:00Z', { has_attachments: true }),
      // The last minute of November 20 in Florida is already the 21st in UTC.
      mail('q-late', '2026-11-21T04:59:30Z'), mail('q-next', '2026-11-21T05:00:00Z'),
    ]).returning(['id', 'gmail_id']);
    await database('email_attachments').insert({ email_id: rows.find((row) => row.gmail_id === 'q-file').id, filename: 'Signed-WDO_report.pdf' });
    for (const [search, found] of [
      ['zebrawho from richard', ['q-form', 'q-richard']],
      ['emails from "rs@example.invalid"', ['q-richard']],
      ['zebrawho richard', ['q-about', 'q-form', 'q-richard']],
      ['zebrawho cc dana', ['q-about']], ['zebrawho dana', ['q-about']], ['zebrawho to:kim', ['q-about']],
      ['zebrawho has attachment', ['q-file']], ['signed-wdo', ['q-file']], ['wdo_report.pdf', ['q-file']],
      ['zebrawho 11/20/2026', ['q-late']], ['zebrawho nov 20 2026', ['q-late']],
      ['zebrawho after 11/20/2026', ['q-next']], ['zebrawho 11/10/2026 to 11/11/2026', ['q-form', 'q-richard']],
      ['subject:zebrawho from richard before 11/11/2026', ['q-richard']],
      ['richard%', []],
    ]) expect([search, await list({ search })]).toEqual([search, found]);
    await database('emails').whereIn('id', rows.map((row) => row.id)).del();
  });

  test('typed words find what the old filter buttons found', async () => {
    const mail = (gmailId, over = {}) => ({ gmail_id: gmailId, subject: 'zebrawords', from_address: 'pat@example.invalid', is_read: true, ...over });
    await database('emails').insert([
      mail('w-unread', { is_read: false }), mail('w-star', { is_starred: true }), mail('w-both', { is_read: false, is_starred: true }),
      mail('w-put-away', { is_archived: true, is_read: false }),
      mail('w-scheduling', { classification: 'scheduling' }), mail('w-customer', { classification: 'customer_request' }),
      mail('w-vendor', { classification: 'vendor' }), mail('w-vendor-bill', { classification: 'vendor_invoice', is_read: false }),
      mail('w-vendor-note', { classification: 'vendor_communication' }), mail('w-state', { classification: 'regulatory' }),
      mail('w-github', { classification: 'regulatory', from_address: 'noreply@github.com' }), mail('w-complaint', { classification: 'complaint' }),
    ]);
    const typed = (words) => list({ search: `${words} zebrawords` });
    const old = (params) => list({ ...params, search: 'zebrawords' });
    for (const [words, params] of [
      ['unread', { category: 'unread' }], ['Starred,', { category: 'starred' }], ['archived', { is_archived: 'true' }],
      ['billing', { category: 'business' }], ['Business & Billing', { category: 'business' }], ['customer', { category: 'customer' }],
      ['customers', { category: 'customer' }], ['vendor', { category: 'vendor' }], ['invoices', { category: 'invoices' }],
      ['complaints', { category: 'complaints' }], ['unread', { is_read: 'false' }],
    ]) {
      const found = await old(params);
      expect(found.length).toBeGreaterThan(0);
      expect([words, await typed(words)]).toEqual([words, found]);
    }
    expect(await typed('unread invoices')).toEqual(['w-vendor-bill']);
    expect(await typed('starred unread')).toEqual(['w-both']);
    // The state alone, as its button gave it.
    expect(await list({ search: 'unread emails' })).toEqual(await list({ category: 'unread' }));
    expect(await list({ search: 'archived' })).toEqual(await list({ is_archived: 'true' }));
    // Part of an address or of a longer word is text, not a state.
    expect(await typed('unread@example.invalid')).toEqual([]);
    // Words narrow Spam Hold too.
    expect(await list({ category: 'quarantine', search: 'unread' })).toEqual(['hold', 'hold-unfinished']);
  });

  test('Important is set in Gmail first, changes only its own label, and is found by its word', async () => {
    const [{ id }] = await database('emails').insert({ gmail_id: 'flagged', subject: 'zebraflag', label_ids: JSON.stringify(['INBOX', 'Label_7']) }).returning('id');
    await database('emails').insert({ gmail_id: 'flag-none', subject: 'zebraflag' });
    const mark = async (body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/email/message/${id}/important`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return [res.status, (await res.json()).label_ids];
    };
    expect(await mark({ important: 'yes' })).toEqual([400, undefined]);
    mockModifyLabels.mockRejectedValueOnce(new Error('Gmail is down'));
    expect(await mark({ important: true })).toEqual([502, undefined]);
    expect(await list({ search: 'important zebraflag' })).toEqual([]);
    expect(await mark({ important: true })).toEqual([200, ['INBOX', 'Label_7', 'IMPORTANT']]);
    expect(await mark({ important: true })).toEqual([200, ['INBOX', 'Label_7', 'IMPORTANT']]);
    expect(mockModifyLabels).toHaveBeenLastCalledWith('flagged', ['IMPORTANT'], []);
    expect(await list({ search: 'important zebraflag' })).toEqual(['flagged']);
    expect(await mark({ important: false })).toEqual([200, ['INBOX', 'Label_7']]);
    expect(mockModifyLabels).toHaveBeenLastCalledWith('flagged', [], ['IMPORTANT']);
    expect(await list({ search: 'important zebraflag' })).toEqual([]);
  });

  test('a snoozed email leaves the inbox until its time, then stands on top', async () => {
    const [{ id }] = await database('emails').insert({ gmail_id: 'later', subject: 'zebranap', received_at: '2020-01-01T12:00:00Z' }).returning('id');
    const snooze = async (until, emailId = id) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/email/message/${emailId}/snooze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ until }) });
      return [res.status, (await res.json()).snoozed_until];
    };
    const unread = async () => (await stats()).unread;
    const morning = `${etDateString(new Date(Date.now() + 30 * 86400000))}T08:00`;
    const morningIso = parseETDateTime(morning).toISOString();
    const stats = async () => (await fetch(`http://127.0.0.1:${server.address().port}/email/stats`)).json();
    expect((await stats()).snooze_back_in_ms).toBeNull();
    const before = await unread();
    for (const bad of [undefined, 'tomorrow', '2020-01-01T08:00', '2099-13-01T08:00']) expect((await snooze(bad))[0]).toBe(400);
    expect(await snooze(morning)).toEqual([200, morningIso]);
    expect(await list({ limit: 200 })).not.toContain('later');
    expect(await unread()).toBe(before - 1);
    // An open page sets its timer by this.
    expect(Math.abs((await stats()).snooze_back_in_ms - (new Date(morningIso) - Date.now()))).toBeLessThan(60000);
    expect(await list({ search: 'zebranap' })).toEqual(['later']);
    expect(await list({ search: 'unread subject:zebranap' })).toEqual(['later']);
    expect(await list({ search: 'snoozed' })).toEqual(['later']);
    // Its time has come: first in the list, though it is years old.
    await database('emails').where({ id }).update({ snoozed_until: database.raw("now() + interval '0 seconds'") });
    expect((await read({})).emails[0].gmail_id).toBe('later');
    expect(await list({ search: 'snoozed' })).toEqual([]);
    expect(await snooze(null)).toEqual([200, null]);
    expect((await read({ limit: 200 })).emails.at(-1).gmail_id).toBe('later');
    const [{ id: put }] = await database('emails').insert({ gmail_id: 'later-put-away', is_archived: true }).returning('id');
    expect((await snooze(morning, put))[0]).toBe(404);
    await database('emails').whereIn('id', [id, put]).del();
  });

  test('a sent question nobody answered in 3 days is in the inbox until it is answered or dismissed', async () => {
    const days = (count) => new Date(Date.now() - count * 86400000).toISOString();
    const sent = (gmailId, over = {}) => ({ gmail_id: gmailId, gmail_thread_id: `t-${gmailId}`, from_address: 'office@example.invalid', to_address: `Riley <${gmailId}@example.invalid>`,
      is_archived: true, is_read: true, label_ids: JSON.stringify(['SENT']), received_at: days(4), body_text: 'Does Friday work for you?\n\nOn Mon, Pat wrote:\n> Hello', ...over });
    const rows = await database('emails').insert([
      sent('nr-waits'), sent('nr-dismiss'),
      sent('nr-new', { received_at: days(2) }), sent('nr-old', { received_at: days(20) }),
      sent('nr-thanks', { body_text: 'Thank you.\nQuestions? Call us.\n\nOn Mon, Pat wrote:\n> Can you come?' }),
      sent('nr-link', { body_text: 'Your link: https://example.invalid/a?b=1' }),
      sent('nr-answered'), { gmail_id: 'nr-answer', gmail_thread_id: 't-nr-answered', from_address: 'other@example.invalid', received_at: days(3) },
      sent('nr-elsewhere'), { gmail_id: 'nr-new-mail', gmail_thread_id: 't-new', from_address: 'NR-elsewhere@example.invalid', received_at: days(1) },
      // Ann is not Joann.
      sent('nr-joann', { to_address: 'Joann <joann@example.invalid>, sam@example.invalid' }), { gmail_id: 'nr-ann-mail', gmail_thread_id: 't-ann', from_address: 'ann@example.invalid', received_at: days(1) },
      sent('nr-draft-only'), sent('nr-draft', { gmail_thread_id: 't-nr-draft-only', label_ids: JSON.stringify(['DRAFT']), received_at: days(1) }),
      sent('nr-self', { label_ids: JSON.stringify(['SENT', 'INBOX']) }), sent('nr-trashed', { label_ids: JSON.stringify(['SENT', 'TRASH']) }),
    ]).returning(['id', 'gmail_id']);
    const reminders = async (params = {}) => (await read({ limit: 200, ...params })).emails.filter((email) => email.no_reply).map((email) => email.gmail_id).sort();
    expect(await reminders()).toEqual(['nr-dismiss', 'nr-draft-only', 'nr-joann', 'nr-waits']);
    expect(await reminders({ search: 'friday' })).toEqual([]);
    expect(await list({ is_archived: 'false', search: 'unread' })).not.toContain('nr-waits');
    // It stands where its three days ended: after mail from today, before mail from three days ago.
    const order = (await read({ limit: 200 })).emails.map((email) => email.gmail_id);
    expect(order.indexOf('nr-waits')).toBeLessThan(order.indexOf('nr-answer'));
    expect(order.indexOf('nr-waits')).toBeGreaterThan(order.indexOf('body'));
    const { id } = rows.find((row) => row.gmail_id === 'nr-dismiss');
    expect((await fetch(`http://127.0.0.1:${server.address().port}/email/message/${id}/no-reply-done`, { method: 'POST' })).status).toBe(200);
    expect(await reminders()).toEqual(['nr-draft-only', 'nr-joann', 'nr-waits']);
    const opened = async (gmailId) => (await (await fetch(`http://127.0.0.1:${server.address().port}/email/message/${rows.find((row) => row.gmail_id === gmailId).id}`)).json()).no_reply;
    expect([await opened('nr-waits'), await opened('nr-dismiss'), await opened('nr-answered')]).toEqual([true, false, false]);
    await database('emails').whereIn('id', rows.map((row) => row.id)).del();
  });
});
