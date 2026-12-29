/**
 * A number marked junk that belongs to an open lead rings the office (sweep #9375 A2, owner 2026-12-28), on real
 * PostgreSQL with the real lead check. The call then carries no junk stamp, which is what keeps it from the
 * missed-call text. Nothing is called or texted. Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

// This suite's own number, used by no other test: a customer another suite left on it would ring as a known customer.
const PHONE = '+19415557316';
const GATE = 'GATE_JUNK_OPEN_LEAD_RINGS';

postgres('a call from a number marked junk', () => {
  let db; let checkInboundBlock; let voice; let textBack;
  let leadId; let techId; let sid;
  const before = process.env[GATE];

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    db = require('../models/db');
    ({ checkInboundBlock } = require('../middleware/spam-block'));
    voice = require('../routes/twilio-voice-webhook')._test;
    textBack = require('../services/missed-call-text-back');
  });
  afterAll(async () => {
    if (before === undefined) delete process.env[GATE]; else process.env[GATE] = before;
    await db.destroy();
  });
  beforeEach(async () => {
    leadId = randomUUID(); techId = randomUUID(); sid = `CA${randomUUID().replace(/-/g, '')}`;
    process.env[GATE] = 'true';
    await mark('silent_voicemail');
  });
  afterEach(async () => {
    await db('blocked_call_attempts').where({ twilio_sid: sid }).del();
    await db('blocked_numbers').where({ number: PHONE }).del();
    await db('leads').where({ id: leadId }).del();
    await db('technicians').where({ id: techId }).del();
  });

  const mark = (type) => db('blocked_numbers').insert({ number: PHONE, block_type: type, blocked_at: new Date() }).onConflict('number').merge();
  const lead = (fields = {}) => db('leads').insert({ id: leadId, first_name: 'Synthetic', phone: PHONE, status: 'new', ...fields });
  const call = (channel = 'voice') => checkInboundBlock({ from: PHONE, to: '+19415550100', channel, twilioSid: sid });
  const attempts = () => db('blocked_call_attempts').where({ twilio_sid: sid });
  // What the voice webhook writes on the call, and what the missed-call text reads from it.
  const textHeldAsJunk = (result) => textBack.failedPreconnectScreen({
    metadata: voice.preconnectScreenStamps({ screenDecision: 'none', silentVoicemailRoute: Boolean(result.silentVoicemail) }),
  });
  const muted = { blocked: false, silentVoicemail: true, blockType: 'silent_voicemail' };

  test.each([
    ['new', {}], ['contacted', { status: 'contacted' }], ['estimate sent', { status: 'estimate_sent' }],
    ['saved with a formatted phone', { phone: '(941) 555-7316' }],
  ])('rings for an open lead (%s), leaves no junk attempt, and the missed-call text treats it as any caller', async (_name, fields) => {
    await lead(fields);
    const result = await call();
    expect(result).toEqual({ blocked: false });
    expect(await attempts()).toHaveLength(0);
    expect(textHeldAsJunk(result)).toBe(false);
  });

  test.each([
    ['no lead', null], ['a lost lead', { status: 'lost' }], ['a spam lead', { status: 'spam' }],
    ['a converted lead', { converted_at: new Date() }], ['a deleted lead', { deleted_at: new Date() }],
    ['another number\'s lead', { phone: '+19415557317' }],
  ])('stays on voicemail, with no missed-call text, for %s', async (_name, fields) => {
    if (fields) await lead(fields);
    const result = await call();
    expect(result).toEqual(muted);
    expect(await attempts()).toHaveLength(1);
    expect(textHeldAsJunk(result)).toBe(true);
  });

  test('a staff number with no lead stays as it was', async () => {
    await db('technicians').insert({ id: techId, name: 'Synthetic Tech', phone: PHONE, employment_status: 'active' });
    expect(await call()).toEqual(muted);
  });

  test('a fully blocked number stays rejected even with an open lead', async () => {
    await mark('hard_block');
    await lead();
    expect(await call()).toMatchObject({ blocked: true, blockType: 'hard_block' });
  });

  test.each([undefined, 'false', '1'])('gate %s: an open lead still goes to voicemail', async (value) => {
    if (value === undefined) delete process.env[GATE]; else process.env[GATE] = value;
    await lead();
    expect(await call()).toEqual(muted);
  });
});
