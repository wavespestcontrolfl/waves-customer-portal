// CI's DB-gated pass runs this against PostgreSQL; the table comes from the
// real migration (20261022130000_scheduled_emails) inside a throwaway schema.
//
// Schedule send: a queued email goes out once, when
// due; a retried schedule request queues one row; Cancel send returns the
// draft; Gmail's possible acceptance is never retried; three definite
// refusals end in 'failed'. Alerts run through the real composer, which
// throws in tests when the copy breaks docs/admin-notifications.md.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  Object.defineProperty(proxy, 'fn', { get: () => mockConn.fn });
  return proxy;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => { req.techRole = 'admin'; req.technicianId = null; next(); },
  requireAdmin: (req, res, next) => next(),
}));
jest.mock('../services/email/gmail-client', () => ({ sendMessage: jest.fn(), getSendAsSignature: jest.fn(async () => '<div>Waves</div>') }));
jest.mock('../services/email/email-sync', () => ({ syncEmails: jest.fn() }));
jest.mock('../services/email/email-classifier', () => ({ classifyEmail: jest.fn() }));
jest.mock('../services/email/email-actions', () => ({ executeAutoAction: jest.fn() }));
jest.mock('../services/email/spam-blocker', () => ({ unblockSender: jest.fn(), manualBlockSender: jest.fn() }));
jest.mock('../services/staff-oauth-state', () => ({}));
// S3, reduced to a map of what was stored.
const mockStored = new Map();
let mockOnDelete = null;
jest.mock('@aws-sdk/client-s3', () => ({
  DeleteObjectCommand: class { constructor(input) { this.gone = input; } },
  PutObjectCommand: class { constructor(input) { this.put = input; } },
  GetObjectCommand: class { constructor(input) { this.get = input; } },
  S3Client: class {
    async send({ put, get, gone }) {
      if (gone) { await mockOnDelete?.(gone.Key); if (mockStored.get(gone.Key) === 'stuck') throw new Error('S3 is down'); return mockStored.delete(gone.Key); }
      if (put) return mockStored.set(put.Key, put.Body);
      if (!mockStored.has(get.Key)) throw new Error('NoSuchKey');
      return { Body: { transformToByteArray: async () => mockStored.get(get.Key) } };
    }
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The alert lands as a notifications row carrying its dedupeKey, which is what
// raiseMissedAlerts looks for.
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async (category, title, body, opts = {}) => {
    await mockConn('notifications').insert({ recipient_type: 'admin', metadata: { dedupeKey: opts.dedupeKey } });
    return { id: 'fixture-alert' };
  }),
  // The shared Done writer, reduced to its effect on the fixture table.
  markAdminDone: jest.fn(async (ids, { by, resolution }) => mockConn('notifications').whereIn('id', ids).whereNull('done_at')
    .update({ done_at: new Date(), done_by: by, resolution })),
}));

const express = require('express');
const gmail = require('../services/email/gmail-client');
const { notifyAdmin } = require('../services/notification-service');
const { sendDueScheduledEmails } = require('../services/email/scheduled-email-sender');
const { deleteOldFiles } = require('../services/email/email-files');
const { recordLeaseFreeJobEnd } = require('../utils/cron-lock');
const migration = require('../models/migrations/20261022130000_scheduled_emails');
const restoredMigration = require('../models/migrations/20261022150000_scheduled_emails_restored_at');
const restoreKeyMigration = require('../models/migrations/20261022160000_scheduled_emails_restore_key');
const sweepIndexMigration = require('../models/migrations/20261022170000_scheduled_emails_sweep_indexes');
const cancelledIndexMigration = require('../models/migrations/20261022180000_scheduled_emails_cancelled_index_drop_restore_key');
const copiesMigration = require('../models/migrations/20261222180000_scheduled_emails_cc_bcc');
const forwardMigration = require('../models/migrations/20261222181000_scheduled_emails_forward');
const filesMigration = require('../models/migrations/20261222182000_email_files');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('scheduled emails on PostgreSQL', () => {
  let database;
  let server;
  const schema = `scheduled_email_${randomUUID().replaceAll('-', '')}`;
  const etIn = (minutes) => new Date(Date.now() + minutes * 60000)
    .toLocaleString('sv-SE', { timeZone: 'America/New_York' }).slice(0, 16).replace(' ', 'T');
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/email${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: 'admin' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  const queue = (extra = {}) => call('POST', '/schedule', {
    to: 'fixture@example.invalid', subject: 'Fixture', body: 'Hi<br>there', draftText: 'Hi\nthere', sendAt: etIn(60), clientKey: randomUUID(), ...extra,
  });
  const cancel = (id, restoreKey = 'fixture-restore-key') => call('POST', `/scheduled/${id}/cancel`, { restoreKey });
  // Due now, and past any retry gap (time has passed since the last attempt).
  const makeDue = (id, extra = {}) => database('scheduled_emails').where({ id }).update({ send_at: database.raw("now() - interval '1 minute'"), claimed_at: null, ...extra });
  const row = (id) => database('scheduled_emails').where({ id }).first();

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    await migration.up(database);
    await restoredMigration.up(database);
    await restoreKeyMigration.up(database);
    await sweepIndexMigration.up(database);
    await cancelledIndexMigration.up(database);
    await copiesMigration.up(database);
    await forwardMigration.up(database);
    await filesMigration.up(database);
    // Minimal stand-ins for the tables the sender reads beside its own.
    await database.schema.createTable('notifications', (t) => {
      t.increments('id'); t.string('recipient_type'); t.jsonb('metadata');
      t.timestamp('done_at', { useTz: true }); t.string('done_by', 64); t.text('resolution'); t.timestamp('read_at', { useTz: true });
    });
    await database.schema.createTable('emails', (t) => { t.uuid('id').primary(); t.string('message_id'); t.string('gmail_id'); t.string('subject'); t.string('from_address'); t.text('body_html'); t.timestamp('received_at'); });
    await database.schema.createTable('job_health', (t) => {
      t.string('job_name').primary(); t.timestamp('last_started_at', { useTz: true }); t.timestamp('last_finished_at', { useTz: true });
      t.integer('last_duration_ms'); t.string('last_status'); t.text('last_error'); t.timestamp('last_success_at', { useTz: true });
      t.integer('consecutive_failures').notNullable().defaultTo(0); t.timestamp('updated_at', { useTz: true });
    });
    mockConn = database;
    const app = express();
    app.use(express.json());
    app.use('/api/admin/email', require('../routes/admin-email'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  });
  beforeEach(() => { jest.clearAllMocks(); });
  afterEach(async () => { await database('scheduled_emails').del(); await database('notifications').del(); await database('emails').del(); });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  test('queues once per client key, lists it, and sends it once when due', async () => {
    const key = randomUUID();
    const first = await queue({ clientKey: key });
    const again = await queue({ clientKey: key, subject: 'Changed' });
    expect(first.status).toBe(200);
    expect(again.body.scheduled.id).toBe(first.body.scheduled.id);
    expect(await database('scheduled_emails').count('* as n').first()).toEqual({ n: '1' });
    expect((await call('GET', '/scheduled')).body.emails.map((e) => e.id)).toEqual([first.body.scheduled.id]);

    expect((await sendDueScheduledEmails()).results).toEqual([]);
    expect(gmail.sendMessage).not.toHaveBeenCalled();

    await makeDue(first.body.scheduled.id);
    gmail.sendMessage.mockImplementation(async (...args) => { await args[5].beforeSend(); return { id: 'gmail-fixture-1' }; });
    expect((await sendDueScheduledEmails()).results).toEqual(['sent']);
    expect(gmail.sendMessage).toHaveBeenCalledWith(
      'fixture@example.invalid',
      'Fixture',
      'Hi<br>there<div><br></div><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div>Waves</div></div>',
      null,
      null,
      expect.objectContaining({ timeoutMs: 60000 }),
    );
    expect(await row(first.body.scheduled.id)).toMatchObject({ status: 'sent', gmail_message_id: 'gmail-fixture-1', attempts: 1 });
    expect((await sendDueScheduledEmails()).results).toEqual([]);
    expect(gmail.sendMessage).toHaveBeenCalledTimes(1);
    expect((await call('GET', '/scheduled')).body.emails).toEqual([]);
  });

  test('Cc and Bcc are listed, and go out with the email', async () => {
    const { body } = await queue({ cc: 'Pat Fixture <pat@example.invalid>, sam@example.invalid', bcc: 'office@example.invalid' });
    const copies = { cc: 'pat@example.invalid, sam@example.invalid', bcc: 'office@example.invalid' };
    expect((await call('GET', '/scheduled')).body.emails[0]).toMatchObject(copies);
    await makeDue(body.scheduled.id);
    gmail.sendMessage.mockResolvedValue({ id: 'gmail-fixture-copies' });
    await sendDueScheduledEmails();
    expect(gmail.sendMessage.mock.calls[0][5]).toMatchObject(copies);
  });

  test('a scheduled forward reads the original when it goes out', async () => {
    const forwardEmailId = randomUUID();
    const { body } = await queue({ forwardEmailId, body: null, draftText: undefined });
    expect((await call('GET', '/scheduled')).body.emails[0]).toMatchObject({ forwardEmailId });
    await makeDue(body.scheduled.id);
    await sendDueScheduledEmails();
    expect(gmail.sendMessage).not.toHaveBeenCalled();
    expect(await row(body.scheduled.id)).toMatchObject({ status: 'scheduled', last_error: expect.stringContaining('no longer here') });

    await database('emails').insert({ id: forwardEmailId, gmail_id: 'g-original', subject: 'Original', from_address: 'pat@example.invalid', body_html: '<p>Original text</p>', received_at: new Date() });
    await makeDue(body.scheduled.id);
    gmail.listMessageFiles = jest.fn(async () => [{ filename: 'plan.pdf', contentType: 'application/pdf', size: 3, load: async () => Buffer.from('pdf') }]);
    gmail.sendMessage.mockResolvedValue({ id: 'gmail-fixture-forward' });
    await sendDueScheduledEmails();
    expect(gmail.listMessageFiles).toHaveBeenCalledWith('g-original');
    const { forward } = gmail.sendMessage.mock.calls[0][5];
    expect(forward.html).toContain('<p>Original text</p>');
    expect(forward.attachments).toEqual([{ filename: 'plan.pdf', contentType: 'application/pdf', content: Buffer.from('pdf') }]);
  });

  describe('attached files', () => {
    const attach = async (name, content = 'pdf bytes', type = 'application/pdf') => {
      const form = new FormData();
      form.append('file', new Blob([content], { type }), name);
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/email/files`, { method: 'POST', body: form });
      return { status: res.status, body: await res.json() };
    };
    const send = (fileIds) => call('POST', '/send', { to: 'fixture@example.invalid', subject: 'Fixture', body: 'Hi', fileIds });
    const sentFiles = () => gmail.sendMessage.mock.calls[0][5].attachments;
    beforeEach(() => { mockStored.clear(); gmail.sendMessage.mockResolvedValue({ id: 'gmail-fixture-files' }); });
    afterEach(() => database('email_files').del());

    test('go out with the email, in the order picked', async () => {
      const photo = (await attach('Pl\u00e1n \u{1F98E}.jpg', 'jpg bytes', 'image/jpeg')).body.file;
      const plan = (await attach('plan.pdf')).body.file;
      expect(photo).toEqual({ id: expect.any(String), name: 'Pl\u00e1n \u{1F98E}.jpg', size: 9 });
      expect((await send([plan.id, photo.id])).status).toBe(200);
      expect(sentFiles()).toEqual([{ filename: 'plan.pdf', contentType: 'application/pdf', content: Buffer.from('pdf bytes') },
        { filename: 'Pl\u00e1n \u{1F98E}.jpg', contentType: 'image/jpeg', content: Buffer.from('jpg bytes') }]);
    });

    test('wait with a scheduled email, and come back when it is cancelled', async () => {
      const { file } = (await attach('plan.pdf')).body;
      const { body } = await queue({ fileIds: [file.id] });
      expect(body.scheduled.files).toEqual([file]);
      expect((await cancel(body.scheduled.id)).body.draft.files).toEqual([file]);
      const again = (await queue({ fileIds: [file.id] })).body.scheduled.id;
      await makeDue(again);
      await sendDueScheduledEmails();
      expect(sentFiles()).toEqual([{ filename: 'plan.pdf', contentType: 'application/pdf', content: Buffer.from('pdf bytes') }]);
    });

    test('one that cannot be read back stops the send, now or later', async () => {
      const { file } = (await attach('plan.pdf')).body;
      const { id } = (await queue({ fileIds: [file.id] })).body.scheduled;
      mockStored.clear();
      expect(await send([file.id])).toEqual({ status: 502, body: { status: 'failed', error: 'An attached file could not be opened. Nothing was sent. Try again.' } });
      await makeDue(id);
      await sendDueScheduledEmails();
      expect(gmail.sendMessage).not.toHaveBeenCalled();
      expect((await row(id)).last_error).toContain('could not be opened');
    });

    test.each([
      ['a file that is gone', async () => [randomUUID()], 'no longer here'],
      ['something that is not a file', async () => ['../secrets'], 'up to 20 files'],
      ['text in place of a list', async () => 'plan', 'up to 20 files'],
      ['more than Gmail takes', async () => {
        const ids = [(await attach('a.pdf')).body.file.id, (await attach('b.pdf')).body.file.id];
        await database('email_files').update({ size: 10e6 });
        return ids;
      }, 'up to 18 MB'],
    ])('%s is refused before anything is sent or queued', async (_, make, reason) => {
      const fileIds = await make();
      expect(await send(fileIds)).toMatchObject({ status: 400, body: { status: 'failed', error: expect.stringContaining(reason) } });
      expect(await queue({ fileIds })).toMatchObject({ status: 400, body: { keyChecked: true, error: expect.stringContaining(reason) } });
      expect(gmail.sendMessage).not.toHaveBeenCalled();
    });

    test('stored copies go after 30 days, unless a scheduled email still needs them', async () => {
      const kept = {}, ids = {};
      for (const name of ['new', 'unused', 'stuck', 'waiting', 'failed', 'takenBack', 'sent']) ids[name] = (await attach(`${name}.pdf`)).body.file.id;
      const schedule = async (name, change) => {
        const { scheduled } = (await queue({ fileIds: [ids[name]] })).body;
        await database('scheduled_emails').where({ id: scheduled.id }).update(change);
      };
      const old = database.raw("now() - interval '31 days'");
      await schedule('waiting', { updated_at: old });
      await schedule('failed', { status: 'failed', updated_at: old });
      await schedule('takenBack', { status: 'cancelled' });
      await schedule('sent', { status: 'sent', updated_at: old });
      await database('email_files').whereNot({ id: ids.new }).update({ created_at: old });
      mockStored.set(`email-files/${ids.stuck}`, 'stuck');

      await expect(deleteOldFiles()).rejects.toThrow('1 of 3');
      for (const { name } of await database('email_files').select('name')) kept[name] = true;
      // A copy that could not be deleted keeps its row, so the next night tries again.
      expect(Object.keys(kept).sort()).toEqual(['failed.pdf', 'new.pdf', 'stuck.pdf', 'takenBack.pdf', 'waiting.pdf']);
      expect(mockStored.size).toBe(5);

      mockStored.set(`email-files/${ids.stuck}`, 'ok');
      expect(await deleteOldFiles()).toBe(1);
      expect(await send([ids.stuck])).toMatchObject({ status: 400, body: { error: expect.stringContaining('attach it again') } });
    });

    // The portal's image installs ffmpeg; a machine without it skips this one.
    const { spawnSync } = require('child_process');
    const ffmpeg = (...args) => spawnSync('ffmpeg', ['-v', 'error', ...args], { maxBuffer: 64e6 });
    (ffmpeg('-version').error ? test.skip : test)('a video uploaded in parts comes back as one smaller MP4', async () => {
      const clip = `${require('os').tmpdir()}/${randomUUID()}.mov`;
      ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '10', '-metadata', 'location=+27.3-082.5/', clip);
      const video = require('fs').readFileSync(clip);
      require('fs').unlinkSync(clip);
      const upload = async (bytes) => {
        const half = Math.ceil(bytes.length / 2);
        return [(await attach('clip.mov', bytes.subarray(0, half), 'video/quicktime')).body.file.id, (await attach('clip.mov', bytes.subarray(half), 'video/quicktime')).body.file.id];
      };
      const { body: { file } } = await call('POST', '/files/video', { parts: await upload(video), name: 'clip.mov', room: 1e6 });
      expect(file.name).toBe('clip.mp4');
      expect(file.size).toBeLessThan(1e6);
      const made = mockStored.get(`email-files/${file.id}`);
      expect(made.length).toBe(file.size);
      expect(made.subarray(4, 8).toString()).toBe('ftyp');
      expect(made.includes('+27.3')).toBe(false);
      // The parts are gone.
      expect(await database('email_files').select('id')).toEqual([{ id: file.id }]);

      // Not a video after all: it goes as it is if it fits, and is refused if it does not.
      const text = Buffer.from('#EXTM3U\nfile:///etc/passwd');
      expect((await call('POST', '/files/video', { parts: await upload(text), name: 'list.mov', room: 1e6 })).body.file).toMatchObject({ name: 'list.mov', size: text.length });
      expect((await call('POST', '/files/video', { parts: await upload(text), name: 'list.mov', room: 5 })).body).toEqual({ error: 'This video could not be made small enough. Trim it and attach it again.' });
      expect((await call('POST', '/files/video', { parts: ['../x'], name: 'a.mov', room: 5 })).status).toBe(400);
    });

    test('a video too long to stay clear is refused with a length that fits', () => {
      const { planVideo } = require('../services/email/email-video');
      expect(planVideo(30, 18e6)).toEqual({ kbps: 2500, edge: 1280 });
      expect(planVideo(240, 18e6)).toEqual({ kbps: 476, edge: 854 });
      expect(() => planVideo(900, 18e6)).toThrow('Trim it to 5 minutes');
      expect(() => planVideo(900, 3e6)).toThrow('Trim it to 50 seconds');
      expect(() => planVideo(30, 1e5)).toThrow('no room left');
    });

    test('a file chosen for an email while the cleanup runs is kept, or refused if it has just gone', async () => {
      const first = (await attach('first.pdf')).body.file.id, second = (await attach('second.pdf')).body.file.id;
      await database('email_files').update({ created_at: database.raw("now() - interval '31 days'") });
      await database('email_files').where({ id: first }).update({ created_at: database.raw("now() - interval '32 days'") });
      let late;
      mockOnDelete = async () => {
        late = queue({ fileIds: [first] });
        expect((await queue({ fileIds: [second] })).status).toBe(200);
      };
      expect(await deleteOldFiles().finally(() => { mockOnDelete = null; })).toBe(1);
      expect(await late).toMatchObject({ status: 400, body: { error: expect.stringContaining('attach it again') } });
      expect([...mockStored.keys()]).toEqual([`email-files/${second}`]);
      expect(await database('email_files').pluck('id')).toEqual([second]);
    });

    test('a forward and the files beside it share one size limit', async () => {
      const { file } = (await attach('plan.pdf')).body;
      await database('email_files').update({ size: 10e6 });
      const forwardEmailId = randomUUID();
      await database('emails').insert({ id: forwardEmailId, gmail_id: 'g-original', received_at: new Date() });
      gmail.listMessageFiles = jest.fn(async () => [{ filename: 'big.pdf', size: 10e6, load: async () => Buffer.from('x') }]);
      const res = await call('POST', '/send', { to: 'fixture@example.invalid', body: 'Hi', forwardEmailId, fileIds: [file.id] });
      expect(res.body.error).toContain('too large');
      expect(gmail.sendMessage).not.toHaveBeenCalled();
    });

    test('a type Gmail blocks, an empty file and one over the limit are refused when picked', async () => {
      expect(await attach('setup.EXE')).toEqual({ status: 415, body: { error: 'Gmail does not send this type of file.' } });
      expect((await attach('empty.pdf', '')).status).toBe(400);
      expect(await attach('huge.mov', Buffer.alloc(18 * 1024 * 1024 + 1))).toEqual({ status: 413, body: { error: 'Attachments can add up to 18 MB at most.' } });
      expect(mockStored.size).toBe(0);
    });

    test('a name keeps its ending and loses folders', async () => {
      expect((await attach(`C:\\papers\\${'a'.repeat(300)}.pdf`)).body.file.name).toBe(`${'a'.repeat(180)}.pdf`);
    });
  });

  test('a bad Cc address queues nothing, and voids the key so a late copy cannot queue', async () => {
    const clientKey = randomUUID();
    const refused = await queue({ clientKey, cc: 'pat@example.invalid, sam' });
    expect(refused).toEqual({ status: 400, body: { error: 'Check the Cc address "sam".', keyChecked: true } });
    expect((await queue({ clientKey })).body.scheduled.status).toBe('cancelled');
    expect((await call('GET', '/scheduled')).body.emails).toEqual([]);
  });

  test('a reply goes out in its Gmail thread with the source Message-ID', async () => {
    const replyEmailId = randomUUID();
    await database('emails').insert({ id: replyEmailId, message_id: '<source-fixture@example.invalid>' });
    const { body } = await queue({ threadId: 'thread-fixture', replyEmailId });
    await makeDue(body.scheduled.id);
    gmail.sendMessage.mockResolvedValue({ id: 'gmail-fixture-2' });
    await sendDueScheduledEmails();
    expect(gmail.sendMessage).toHaveBeenCalledWith(
      'fixture@example.invalid',
      'Fixture',
      'Hi<br>there<div><br></div><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div>Waves</div></div>',
      'thread-fixture',
      '<source-fixture@example.invalid>',
      expect.objectContaining({ timeoutMs: 60000 }),
    );
  });

  test('an alert whose write failed is raised on the next run, and the failing run reads as failed', async () => {
    const { body } = await queue();
    await makeDue(body.scheduled.id);
    gmail.sendMessage.mockRejectedValue(Object.assign(new Error('timeout'), { providerOutcome: { outcomeUnknown: true } }));
    notifyAdmin.mockRejectedValueOnce(new Error('notifications down'));
    notifyAdmin.mockRejectedValueOnce(new Error('notifications down'));
    await expect(sendDueScheduledEmails()).rejects.toMatchObject({ summary: { results: ['outcome_unknown'], missedAlerts: 1 } });
    expect(await database('notifications')).toHaveLength(0);
    expect((await sendDueScheduledEmails()).missedAlerts).toBe(0);
    expect(await database('notifications')).toHaveLength(1);
    expect((await sendDueScheduledEmails()).missedAlerts).toBe(0);
    expect(notifyAdmin).toHaveBeenCalledTimes(3);
    expect(gmail.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('Cancel send returns the draft, stops the send, and repeats safely; a sent email cannot be cancelled', async () => {
    const { body } = await queue();
    const cancelled = await cancel(body.scheduled.id);
    expect(cancelled.body.draft).toMatchObject({ to: 'fixture@example.invalid', subject: 'Fixture', draftText: 'Hi\nthere', status: 'cancelled' });
    await makeDue(body.scheduled.id, { status: 'cancelled' });
    await sendDueScheduledEmails();
    expect(gmail.sendMessage).not.toHaveBeenCalled();
    expect((await call('GET', '/scheduled')).body.emails).toEqual([expect.objectContaining({ id: body.scheduled.id, status: 'cancelled' })]);
    // The text comes back once: a repeat (another tab, a lost answer) gets 409.
    const repeated = await cancel(body.scheduled.id);
    expect(repeated).toMatchObject({ status: 409, body: { cancelled: true } });

    const sent = await queue();
    await makeDue(sent.body.scheduled.id, { status: 'sent' });
    expect((await cancel(sent.body.scheduled.id)).status).toBe(409);
  });

  test('a possible Gmail acceptance is never retried and rings one alert', async () => {
    const { body } = await queue();
    await makeDue(body.scheduled.id);
    gmail.sendMessage.mockRejectedValue(Object.assign(new Error('timeout'), { providerOutcome: { outcomeUnknown: true } }));
    expect((await sendDueScheduledEmails()).results).toEqual(['outcome_unknown']);
    expect((await sendDueScheduledEmails()).results).toEqual([]);
    expect(gmail.sendMessage).toHaveBeenCalledTimes(1);
    expect(await row(body.scheduled.id)).toMatchObject({ status: 'outcome_unknown' });
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifyAdmin.mock.calls[0][1]).toBe('Comms — check Sent for a scheduled email');
    expect(notifyAdmin.mock.calls[0][2]).not.toContain('fixture@example.invalid');
    // The list and the cancelled draft both say Gmail may have it.
    expect((await call('GET', '/scheduled')).body.emails[0]).toMatchObject({ status: 'outcome_unknown', mayHaveSent: true });
    expect((await cancel(body.scheduled.id)).body.draft).toMatchObject({ status: 'cancelled', mayHaveSent: true });
  });

  test('three definite refusals end in failed with one alert; Back to draft still works', async () => {
    const { body } = await queue();
    gmail.sendMessage.mockRejectedValue(new Error('Pre-send failure'));
    const outcomes = [];
    for (let i = 0; i < 3; i += 1) {
      await makeDue(body.scheduled.id);
      outcomes.push(...(await sendDueScheduledEmails()).results);
    }
    expect(outcomes).toEqual(['retry', 'retry', 'failed']);
    expect(await row(body.scheduled.id)).toMatchObject({ status: 'failed', attempts: 3 });
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect((await cancel(body.scheduled.id)).body.draft).toMatchObject({ draftText: 'Hi\nthere' });
  });

  test('each run tries each due email once; a refusal does not hold up the others', async () => {
    const refused = await queue({ to: 'refused@example.invalid' });
    const good = await queue({ to: 'good@example.invalid' });
    await makeDue(refused.body.scheduled.id, { send_at: database.raw("now() - interval '2 minutes'") });
    await makeDue(good.body.scheduled.id);
    gmail.sendMessage.mockImplementation(async (to) => {
      if (to === 'refused@example.invalid') throw new Error('Pre-send failure');
      return { id: 'gmail-good' };
    });
    expect((await sendDueScheduledEmails()).results).toEqual(['retry', 'sent']);
    expect(gmail.sendMessage).toHaveBeenCalledTimes(2);
    expect(await row(refused.body.scheduled.id)).toMatchObject({ status: 'scheduled', attempts: 1 });
    expect(await row(good.body.scheduled.id)).toMatchObject({ status: 'sent' });
  });

  test('a claim left by a dead process becomes outcome_unknown, never a second send', async () => {
    const { body } = await queue();
    await makeDue(body.scheduled.id, { status: 'sending', claimed_at: database.raw("now() - interval '11 minutes'"), attempts: 1 });
    const result = await sendDueScheduledEmails();
    expect(result.settled).toBe(1);
    expect(gmail.sendMessage).not.toHaveBeenCalled();
    expect(await row(body.scheduled.id)).toMatchObject({ status: 'outcome_unknown' });
  });

  test('two cancels at once: exactly one gets the text', async () => {
    const { body } = await queue();
    const [a, b] = await Promise.all([cancel(body.scheduled.id), cancel(body.scheduled.id)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find((r) => r.status === 200).body.draft).toMatchObject({ draftText: 'Hi\nthere' });
  });

  test('an alert that notifyAdmin did not write (null) counts as missed', async () => {
    const { body } = await queue();
    await makeDue(body.scheduled.id);
    gmail.sendMessage.mockRejectedValue(Object.assign(new Error('timeout'), { providerOutcome: { outcomeUnknown: true } }));
    notifyAdmin.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(sendDueScheduledEmails()).rejects.toMatchObject({ summary: { missedAlerts: 1 } });
    expect((await sendDueScheduledEmails()).missedAlerts).toBe(0);
    expect(await database('notifications')).toHaveLength(1);
  });

  test('cancelled emails stay listed read-only for 30 days, newest 100; void rows never show', async () => {
    const old = Array.from({ length: 105 }, (_, i) => ({
      to_address: `old${i}@example.invalid`, subject: 'Old', body_html: 'x', draft_text: 'x', status: 'cancelled',
      send_at: database.raw("now() + interval '1 day'"), cancelled_at: database.raw(`now() - interval '${i + 1} hours'`),
      restored_at: database.raw('now()'), client_key: randomUUID(),
    }));
    await database('scheduled_emails').insert(old);
    await database('scheduled_emails').insert({ to_address: 'stale@example.invalid', subject: 'Stale', body_html: 'x', draft_text: 'x', status: 'cancelled',
      send_at: database.raw('now()'), cancelled_at: database.raw("now() - interval '31 days'"), restored_at: database.raw('now()'), client_key: randomUUID() });
    await call('POST', '/schedule/reconcile', { clientKey: randomUUID() });
    const listed = (await call('GET', '/scheduled')).body.emails;
    expect(listed).toHaveLength(100);
    expect(listed.every((e) => e.status === 'cancelled' && e.to !== '' && e.to !== 'stale@example.invalid')).toBe(true);
  });

  test('old settled rows never hide a queued email from the list', async () => {
    const old = Array.from({ length: 120 }, (_, i) => ({
      to_address: `old${i}@example.invalid`, subject: 'Old', body_html: 'x', draft_text: 'x', status: 'failed',
      send_at: database.raw(`now() - interval '${i + 2} days'`), client_key: randomUUID(),
    }));
    await database('scheduled_emails').insert(old);
    const { body } = await queue();
    const listed = (await call('GET', '/scheduled')).body.emails;
    expect(listed.some((e) => e.id === body.scheduled.id && e.status === 'scheduled')).toBe(true);
    // Every unresolved row stays listed: its alert says Back to draft.
    expect(listed.filter((e) => e.status === 'failed')).toHaveLength(120);
  });

  test('job health: a success never hides a failure that finished after it started', async () => {
    const health = () => database('job_health').where({ job_name: 'scheduled-email-send' }).first();
    const t0 = Date.now() - 5000;
    await recordLeaseFreeJobEnd('scheduled-email-send', Date.now() - 1000, new Error('sweep failed'));
    expect(await health()).toMatchObject({ last_status: 'failed', consecutive_failures: 1 });
    // A concurrent sweep that started before the failure finished.
    await recordLeaseFreeJobEnd('scheduled-email-send', t0, null);
    expect(await health()).toMatchObject({ last_status: 'failed', consecutive_failures: 1 });
    // A sweep of a later scheduled minute (the same minute's would not clear it).
    await recordLeaseFreeJobEnd('scheduled-email-send', (Math.floor(Date.now() / 60000) + 1) * 60000 + 1000, null);
    expect(await health()).toMatchObject({ last_status: 'success', consecutive_failures: 0, last_error: null });
    await database('job_health').del();
  });

  test('a retry that finds its email failed uses up the row, so Back to draft cannot return it again', async () => {
    const clientKey = randomUUID();
    const { body } = await queue({ clientKey });
    await database('scheduled_emails').where({ id: body.scheduled.id }).update({ status: 'failed' });
    const retry = await queue({ clientKey });
    expect(retry.body.scheduled).toMatchObject({ id: body.scheduled.id, status: 'failed' });
    expect(await row(body.scheduled.id)).toMatchObject({ status: 'cancelled' });
    expect((await row(body.scheduled.id)).restored_at).not.toBeNull();
    // Listed read-only (Show text); it can no longer be taken into a draft.
    expect((await call('GET', '/scheduled')).body.emails).toEqual([expect.objectContaining({ id: body.scheduled.id, status: 'cancelled' })]);
    expect((await cancel(body.scheduled.id)).status).toBe(409);
  });

  test('reconcile voids an unknown key so a late request cannot queue, and returns a known row', async () => {
    const clientKey = randomUUID();
    expect((await call('POST', '/schedule/reconcile', { clientKey })).body).toEqual({ success: true, scheduled: null });
    // The original request lands afterwards: it finds the void row.
    const late = await queue({ clientKey });
    expect(late.body.scheduled).toMatchObject({ status: 'cancelled' });
    expect(await database('scheduled_emails').where({ client_key: clientKey })).toHaveLength(1);
    expect((await call('GET', '/scheduled')).body.emails).toEqual([]);
    await makeDue(late.body.scheduled.id, { status: 'cancelled' });
    expect((await sendDueScheduledEmails()).results).toEqual([]);
    const knownKey = randomUUID();
    const known = await queue({ clientKey: knownKey });
    expect((await call('POST', '/schedule/reconcile', { clientKey: knownKey })).body.scheduled)
      .toMatchObject({ id: known.body.scheduled.id, status: 'scheduled' });
  });

  test('a time refusal voids its key, so a first request landing later cannot queue', async () => {
    const clientKey = randomUUID();
    const refused = await queue({ clientKey, sendAt: etIn(-5) });
    expect(refused).toMatchObject({ status: 400, body: { keyChecked: true } });
    const late = await queue({ clientKey });
    expect(late.body.scheduled).toMatchObject({ status: 'cancelled' });
    expect((await call('GET', '/scheduled')).body.emails).toEqual([]);
  });

  test('alerts close from the row state: taken back, or the Sent check answered on the email', async () => {
    const alertOpen = async (id) => (await database('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`scheduled-email:${id}`]).first()).done_at === null;
    const rows = {};
    for (const name of ['refused', 'inSent', 'notSent']) rows[name] = (await queue({ to: `${name}@example.invalid` })).body.scheduled.id;
    await database('scheduled_emails').where({ id: rows.refused }).update({ status: 'failed' });
    await database('scheduled_emails').whereIn('id', [rows.inSent, rows.notSent]).update({ status: 'outcome_unknown' });
    await sendDueScheduledEmails();
    for (const id of Object.values(rows)) expect(await alertOpen(id)).toBe(true);
    await cancel(rows.refused);
    expect((await call('POST', `/scheduled/${rows.inSent}/sent-check`, { inSent: true })).status).toBe(200);
    expect((await call('POST', `/scheduled/${rows.notSent}/sent-check`, { inSent: false })).status).toBe(200);
    expect(await row(rows.inSent)).toMatchObject({ status: 'sent' });
    expect(await row(rows.notSent)).toMatchObject({ status: 'cancelled' });
    // Not in Sent used up the recovery copy: no second draft from the list.
    expect((await cancel(rows.notSent)).status).toBe(409);
    await sendDueScheduledEmails();
    for (const id of Object.values(rows)) expect(await alertOpen(id)).toBe(false);
    expect((await call('POST', `/scheduled/${rows.inSent}/sent-check`, {})).status).toBe(400);
    // A check on an email already taken back elsewhere is not a success.
    const unclear = (await queue({ to: 'taken@example.invalid' })).body.scheduled.id;
    await database('scheduled_emails').where({ id: unclear }).update({ status: 'outcome_unknown' });
    await cancel(unclear);
    expect(await call('POST', `/scheduled/${unclear}/sent-check`, { inSent: false })).toMatchObject({ status: 409, body: { status: 'cancelled' } });
  });

  test('a taken-back email that may have gone out keeps its alert until the Sent check is recorded', async () => {
    const alertOpen = async (id) => (await database('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`scheduled-email:${id}`]).first()).done_at === null;
    const { body } = await queue();
    await makeDue(body.scheduled.id);
    gmail.sendMessage.mockRejectedValue(Object.assign(new Error('timeout'), { providerOutcome: { outcomeUnknown: true } }));
    await sendDueScheduledEmails();
    expect((await cancel(body.scheduled.id)).body.draft).toMatchObject({ mayHaveSent: true });
    await sendDueScheduledEmails();
    expect(await alertOpen(body.scheduled.id)).toBe(true);
    // Without takenBack the server refuses: this row was taken back.
    expect((await call('POST', `/scheduled/${body.scheduled.id}/sent-check`, { inSent: false })).status).toBe(409);
    expect((await call('POST', `/scheduled/${body.scheduled.id}/sent-check`, { inSent: false, takenBack: true })).status).toBe(200);
    expect((await call('POST', `/scheduled/${body.scheduled.id}/sent-check`, { inSent: false, takenBack: true })).status).toBe(200);
    expect((await call('GET', '/scheduled')).body.emails[0]).toMatchObject({ status: 'cancelled', mayHaveSent: false });
    await sendDueScheduledEmails();
    expect(await alertOpen(body.scheduled.id)).toBe(false);
  });

  test('job health: a success never hides a failure of the same scheduled minute', async () => {
    const health = () => database('job_health').where({ job_name: 'fence-fixture' }).first();
    const minute = Math.floor(Date.now() / 60000) * 60000;
    await recordLeaseFreeJobEnd('fence-fixture', minute + 1000, new Error('fast failure'));
    // A slightly late replica of the same minute starts after that failure finished.
    await recordLeaseFreeJobEnd('fence-fixture', Date.now() + 5, null);
    expect(await health()).toMatchObject({ last_status: 'failed' });
    await database('job_health').del();
  });

  test('reconcile answers null for a key that was never queued', async () => {
    expect((await call('POST', '/schedule/reconcile', { clientKey: randomUUID() })).body).toEqual({ success: true, scheduled: null });
  });

  test('a refused email waits a minute before any replica tries it again', async () => {
    const { body } = await queue();
    await makeDue(body.scheduled.id);
    gmail.sendMessage.mockRejectedValue(new Error('Pre-send failure'));
    expect((await sendDueScheduledEmails()).results).toEqual(['retry']);
    // Another replica's sweep right after (its own tried list is empty).
    expect((await sendDueScheduledEmails()).results).toEqual([]);
    expect(await row(body.scheduled.id)).toMatchObject({ status: 'scheduled', attempts: 1 });
    await database('scheduled_emails').where({ id: body.scheduled.id }).update({ claimed_at: database.raw("now() - interval '61 seconds'") });
    expect((await sendDueScheduledEmails()).results).toEqual(['retry']);
  });

  test('a failed claim still sends the rows already claimed, and the run reads as failed', async () => {
    const first = await queue({ to: 'first@example.invalid' });
    const second = await queue({ to: 'second@example.invalid' });
    await makeDue(first.body.scheduled.id, { send_at: database.raw("now() - interval '2 minutes'") });
    await makeDue(second.body.scheduled.id);
    let claims = 0;
    const flaky = (...args) => database(...args);
    flaky.fn = database.fn;
    flaky.raw = (sql, ...rest) => {
      if (/SET status = 'sending'/.test(sql) && (claims += 1) === 2) return Promise.reject(new Error('claim down'));
      return database.raw(sql, ...rest);
    };
    gmail.sendMessage.mockResolvedValue({ id: 'gmail-first' });
    await expect(sendDueScheduledEmails({ conn: flaky })).rejects.toMatchObject({ summary: { results: ['sent', 'error'] } });
    expect(await row(first.body.scheduled.id)).toMatchObject({ status: 'sent' });
    expect(await row(second.body.scheduled.id)).toMatchObject({ status: 'scheduled' });
  });

  test('a claim settled by another sweep before the Gmail request stops the send', async () => {
    const { body } = await queue();
    await makeDue(body.scheduled.id);
    let requested = false;
    gmail.sendMessage.mockImplementation(async (...args) => {
      // Sign-in stalled; meanwhile another replica settled the stale claim.
      await database('scheduled_emails').where({ id: body.scheduled.id }).update({ status: 'outcome_unknown' });
      await args[5].beforeSend();
      requested = true;
      return { id: 'gmail-late' };
    });
    expect((await sendDueScheduledEmails()).results).toEqual(['claim_lost']);
    expect(requested).toBe(false);
    expect(await row(body.scheduled.id)).toMatchObject({ status: 'outcome_unknown' });
  });

  test('an accepted email that cannot be recorded as sent makes the run unhealthy, never a resend', async () => {
    const { body } = await queue();
    await makeDue(body.scheduled.id);
    const flaky = (...args) => {
      const qb = database(...args);
      const update = qb.update.bind(qb);
      qb.update = (fields, ...rest) => (fields?.status === 'sent' ? Promise.reject(new Error('db down')) : update(fields, ...rest));
      return qb;
    };
    flaky.fn = database.fn;
    flaky.raw = (...args) => database.raw(...args);
    gmail.sendMessage.mockImplementation(async (...args) => { await args[5].beforeSend(); return { id: 'gmail-accepted' }; });
    await expect(sendDueScheduledEmails({ conn: flaky })).rejects.toMatchObject({ summary: { results: ['sent_unrecorded'] } });
    expect(await row(body.scheduled.id)).toMatchObject({ status: 'sending' });
    expect((await sendDueScheduledEmails()).results).toEqual([]);
    expect(gmail.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('due emails go to Gmail up to five at a time', async () => {
    for (let i = 0; i < 6; i += 1) {
      const { body } = await queue({ to: `batch${i}@example.invalid` });
      await makeDue(body.scheduled.id);
    }
    let live = 0;
    let peak = 0;
    gmail.sendMessage.mockImplementation(async () => {
      live += 1; peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, 30));
      live -= 1;
      return { id: `gmail-${randomUUID()}` };
    });
    expect((await sendDueScheduledEmails()).results).toEqual(Array(6).fill('sent'));
    expect(peak).toBe(5);
  });
});
