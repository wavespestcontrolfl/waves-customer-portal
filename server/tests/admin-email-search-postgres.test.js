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
  return proxy;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => next(),
  requireAdmin: (req, res, next) => next(),
}));
jest.mock('../services/email/gmail-client', () => ({}));
jest.mock('../services/email/email-sync', () => ({ syncEmails: jest.fn() }));
jest.mock('../services/email/email-classifier', () => ({ classifyEmail: jest.fn() }));
jest.mock('../services/email/email-actions', () => ({ executeAutoAction: jest.fn() }));
jest.mock('../services/email/spam-blocker', () => ({ unblockSender: jest.fn(), manualBlockSender: jest.fn() }));
jest.mock('../services/staff-oauth-state', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const express = require('express');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('Email list on PostgreSQL', () => {
  let database;
  let server;
  const schema = `email_search_${randomUUID().replaceAll('-', '')}`;
  const list = async (params) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/email/inbox?${new URLSearchParams(params)}`);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.total).toBe(body.emails.length);
    return body.emails.map((email) => email.gmail_id).sort();
  };

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    await database.schema.createTable('emails', (t) => {
      t.uuid('id').primary().defaultTo(database.raw('gen_random_uuid()'));
      ['gmail_id', 'gmail_thread_id', 'from_address', 'from_name', 'reply_to', 'subject', 'snippet', 'classification', 'auto_action'].forEach((name) => t.string(name));
      ['to_address', 'body_text'].forEach((name) => t.text(name));
      ['has_attachments', 'is_read', 'is_starred', 'is_archived'].forEach((name) => t.boolean(name).defaultTo(false));
      ['extracted_data', 'label_ids'].forEach((name) => t.jsonb(name));
      ['customer_id', 'expense_id'].forEach((name) => t.uuid(name));
      t.timestamp('received_at', { useTz: true }).defaultTo(database.fn.now());
    });
    await database.schema.createTable('email_attachments', (t) => { t.uuid('email_id'); });
    mockConn = database;
    const mail = (gmailId, over = {}) => ({ gmail_id: gmailId, from_name: 'Pat Sample', from_address: 'pat@example.invalid', subject: 'Hello', snippet: 'Short', ...over });
    await database('emails').insert([
      mail('body', { body_text: 'Please check the palmetto hedge by the gate' }),
      mail('recipient', { to_address: 'office-two@example.invalid' }),
      mail('lead', { classification: 'lead_inquiry' }),
      mail('invoice', { classification: 'vendor_invoice' }),
      mail('hold', { auto_action: 'spam_quarantined', is_archived: true }),
      mail('hold-unfinished', { auto_action: 'spam_quarantine_ambiguous', is_archived: true }),
      mail('put-away', { is_archived: true }),
      mail('put-away-auto', { is_archived: true, auto_action: 'newsletter_archived' }),
      mail('short-word', { body_text: 'We are going to rake by noon' }),
      mail('sent', { is_archived: true, label_ids: JSON.stringify(['SENT']), gmail_thread_id: 'thread-1', body_text: 'Sent words about palmetto' }),
      mail('draft', { is_archived: true, label_ids: JSON.stringify(['DRAFT']), gmail_thread_id: 'thread-1', body_text: 'Draft words about palmetto' }),
      mail('spam', { is_archived: true, label_ids: JSON.stringify(['SPAM']) }),
      mail('trashed', { is_archived: true, label_ids: JSON.stringify(['TRASH', 'IMPORTANT']) }),
    ]);
    const app = express();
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
  ])('search finds %s', async (_label, search, found) => {
    expect(await list({ search })).toEqual(found);
  });

  test('Archived lists mail that was put away, and a search there finds sent mail too', async () => {
    expect(await list({ is_archived: 'true' })).toEqual(['hold', 'hold-unfinished', 'put-away', 'put-away-auto']);
    expect(await list({ is_archived: 'true', search: 'palmetto' })).toEqual(['sent']);
  });

  test('a conversation shows what was sent, and never an unsent draft', async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/email/thread/thread-1`);
    expect((await res.json()).thread.map((email) => email.gmail_id)).toEqual(['sent']);
  });

  test('Spam Hold lists mail whose hold did not finish', async () => {
    expect(await list({ category: 'quarantine' })).toEqual(['hold', 'hold-unfinished']);
  });
});
