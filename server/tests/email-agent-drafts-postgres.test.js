// CI's DB-gated pass runs this against PostgreSQL, in a throwaway schema with the columns the agent's drafts read.
// A draft somebody edited, or one still waiting for a person, must never be deleted from Gmail (owner 2026-12-23).
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// Gmail, reduced to its saved drafts.
const mockDrafts = new Map();
jest.mock('../services/email/gmail-client', () => ({
  getDraft: jest.fn(async (id) => {
    if (id === 'r-down') throw new Error('Gmail is down');
    if (!mockDrafts.has(id)) throw Object.assign(new Error('Not found'), { code: 404 });
    return { label_ids: ['DRAFT'], gmail_id: `${id}-message`, mime_type: 'text/html', received_at: new Date(), body_html: '', body_text: '', attachments: [], ...mockDrafts.get(id) };
  }),
  deleteDraft: jest.fn(async (id) => { mockDrafts.delete(id); }),
}));

const { DRAFT_READY_SQL, readyDraft, sweepAgentDrafts } = require('../services/email/agent-drafts');

const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

(SKIP ? describe.skip : describe)('agent drafts on PostgreSQL', () => {
  const schema = `agent_drafts_${randomUUID().replaceAll('-', '')}`;
  beforeAll(async () => {
    mockConn = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await mockConn.raw('CREATE SCHEMA ??', [schema]);
    await mockConn.schema.createTable('emails', (t) => {
      t.uuid('id').primary().defaultTo(mockConn.raw('gen_random_uuid()'));
      t.string('gmail_thread_id'); t.string('from_address'); t.string('reply_to'); t.string('to_address'); t.string('cc_address'); t.string('bcc_address'); t.jsonb('label_ids');
      t.text('draft_gmail_id'); t.timestamp('draft_claimed_at', { useTz: true }); t.timestamp('received_at', { useTz: true }); t.timestamp('updated_at', { useTz: true });
    });
    await require('../models/migrations/20261223150000_emails_draft_message_id').up(mockConn);
    await require('../models/migrations/20261229010000_emails_draft_office_note').up(mockConn);
    await mockConn.schema.createTable('scheduled_emails', (t) => { t.increments('id'); t.uuid('reply_email_id'); t.string('status'); });
  });
  beforeEach(() => { process.env.GATE_EMAIL_DRAFT_CLEANUP = 'true'; });
  afterEach(async () => { delete process.env.GATE_EMAIL_DRAFT_CLEANUP; mockDrafts.clear(); await mockConn('emails').del(); await mockConn('scheduled_emails').del(); });
  afterAll(async () => { await mockConn.raw('DROP SCHEMA ?? CASCADE', [schema]); await mockConn.destroy(); });

  let made = 0;
  // An email the agent drafted a reply to. `live` is what Gmail holds now; null = no longer there.
  const drafted = async (row = {}, live = {}) => {
    made += 1;
    const draftId = `r-${made}`;
    if (live) mockDrafts.set(draftId, live);
    const [email] = await mockConn('emails').insert({
      gmail_thread_id: `thread-${made}`, from_address: 'pat@sender.example', label_ids: JSON.stringify(['INBOX']), received_at: daysAgo(1),
      draft_gmail_id: draftId, draft_message_id: `${draftId}-message`, draft_claimed_at: daysAgo(1), ...row,
    }).returning('*');
    return email;
  };
  const wrote = (email, to, cc = '') => mockConn('emails').insert({ gmail_thread_id: email.gmail_thread_id, from_address: 'us@waves.example', to_address: to, cc_address: cc, label_ids: JSON.stringify(['SENT']), received_at: new Date() });
  const ready = async (email) => (await mockConn('emails').where({ id: email.id }).first(mockConn.raw(`${DRAFT_READY_SQL} AS ready`))).ready;
  const stateOf = async (email) => (await mockConn('emails').where({ id: email.id }).first('draft_gmail_id')).draft_gmail_id;

  test('an email shows Draft ready only while a saved draft waits', async () => {
    expect(await ready(await drafted())).toBe(true);
    for (const draft_gmail_id of [null, 'pending', 'pending_auto_send', 'reconciled_existing_draft', 'refused_blank', 'auto_sent:18c', 'draft_removed']) {
      expect(await ready(await drafted({ draft_gmail_id }))).toBe(false);
    }
    expect(await ready(await drafted({ draft_claimed_at: daysAgo(31) }))).toBe(false);
    const queued = await drafted();
    await mockConn('scheduled_emails').insert({ reply_email_id: queued.id, status: 'scheduled' });
    expect(await ready(queued)).toBe(false);
  });

  test('our answer ends Draft ready; a forward to a colleague does not', async () => {
    const answered = await drafted(); await wrote(answered, 'Pat <PAT@sender.example>');
    const relayed = await drafted({ from_address: 'form@relay.example', reply_to: 'lee@home.example' }); await wrote(relayed, 'lee@home.example');
    const forwarded = await drafted({ from_address: 'ann@home.example', reply_to: '' }); await wrote(forwarded, 'Jo Ann <joann@home.example>, ');
    const copied = await drafted(); await wrote(copied, 'new@other.example', 'Pat <pat@sender.example>');
    expect([await ready(answered), await ready(relayed), await ready(copied), await ready(forwarded)]).toEqual([false, false, false, true]);
    await sweepAgentDrafts();
    expect([await stateOf(answered), await stateOf(relayed), await stateOf(forwarded)]).toEqual(['draft_removed', 'draft_removed', forwarded.draft_gmail_id]);
    expect([...mockDrafts.keys()]).toEqual([forwarded.draft_gmail_id]);
  });

  test('an edited draft is never deleted', async () => {
    const edited = await drafted({ draft_claimed_at: daysAgo(31) }, { gmail_id: 'changed-by-a-person' });
    expect(await sweepAgentDrafts()).toMatchObject({ draft_removed: 0, draft_kept: 1 });
    expect(mockDrafts.has(edited.draft_gmail_id)).toBe(true);
    expect(await stateOf(edited)).toBe('draft_kept');
  });

  test('a draft from before message ids were kept is deleted only when it is still as the agent wrote it', async () => {
    const old = { draft_message_id: null, draft_claimed_at: daysAgo(40) };
    const untouched = await drafted(old, { received_at: new Date(daysAgo(40).getTime() + 60 * 1000) });
    const editedLater = await drafted(old, { received_at: daysAgo(39) });
    const editedAtOnce = await drafted(old, { received_at: new Date(daysAgo(40).getTime() + 60 * 1000), mime_type: 'multipart/alternative' });
    await sweepAgentDrafts();
    expect([await stateOf(untouched), await stateOf(editedLater), await stateOf(editedAtOnce)]).toEqual(['draft_removed', 'draft_kept', 'draft_kept']);
  });

  test('with the switch off nothing is deleted, and a draft discarded in Gmail still stops showing', async () => {
    delete process.env.GATE_EMAIL_DRAFT_CLEANUP;
    const old = await drafted({ draft_claimed_at: daysAgo(31) });
    const discarded = await drafted({}, null);
    const inTrash = await drafted({}, { label_ids: ['DRAFT', 'TRASH'] });
    await sweepAgentDrafts();
    expect([await stateOf(old), await stateOf(discarded), await stateOf(inTrash)]).toEqual([old.draft_gmail_id, 'draft_gone', 'draft_gone']);
    expect(mockDrafts.has(old.draft_gmail_id)).toBe(true);
  });

  test('when Gmail cannot be read the draft is left for the next night', async () => {
    const email = await drafted({ draft_gmail_id: 'r-down', draft_claimed_at: daysAgo(31) });
    await expect(sweepAgentDrafts()).rejects.toThrow('1 draft(s) not checked');
    expect(await stateOf(email)).toBe('r-down');
    expect(await readyDraft(email.id)).toEqual({ text: '', files: [], note: '' });
  });

  test('the reply box gets the words, with a Gmail edit and the names of files added there, and not the signature', async () => {
    const signature = '<div><br></div><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><b>Waves Pest Control</b></div>';
    const email = await drafted({ draft_office_note: 'contract length' }, { gmail_id: 'changed-by-a-person', body_html: `<p>Hi Pat,</p><p>We&#39;ll call you.<br/>Thanks</p>${signature}`, attachments: [{ filename: 'Quote.pdf' }] });
    expect(await readyDraft(email.id)).toEqual({ text: "Hi Pat,\n\nWe'll call you.\nThanks", files: ['Quote.pdf'], note: 'contract length' });
    await wrote(email, 'pat@sender.example');
    expect(await readyDraft(email.id)).toEqual({ text: '', files: [], note: '' });
  });
});
