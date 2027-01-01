/** The notes chats leave about their work (services/chat-notes.js), through the real door with two real keys, on real Postgres.
 * Needs DATABASE_URL. Made-up people and work only. */
const crypto = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const suite = SKIP ? describe.skip : describe;

suite('notes about a piece of work', () => {
  const originalEnv = { ...process.env };
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  const mail = (id) => `owner-${id.slice(0, 8)}@synthetic.test`;
  const CHAT = 'session_0123456789abcdefghijkl';
  const NOTE = { name: 'Kite page', goal: 'A page that sells kites', done: 'The list of kites is merged', next: 'Build the order form', waits_on_him: 'Which blue?', links: [CHAT, 'https://github.com/example/example/pull/12', 'claude/kite-page'], finished: false };
  let db; let server; let origin; let first; let second; let stranger;

  const send = async (method, path, token, body) => {
    const response = await fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const staff = (id) => require('jsonwebtoken').sign({ type: 'access', tokenVersion: 1, technicianId: id, role: 'admin', jti: crypto.randomUUID() }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const makeKey = async (id, name) => (await send('POST', '/api/admin/claude-access/keys', staff(id), { name })).body.key;
  const use = async (key, name, args = {}) => JSON.parse((await send('POST', '/api/mcp-admin', key, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body.result.content[0].text);
  const save = async (note, key = first) => (await use(key, 'save_note', note)).data;
  const find = async (args, key = second) => (await use(key, 'find_notes', args)).data;
  const names = ({ notes }) => notes.map(({ name }) => name).sort();

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), GATE_MCP_ADMIN_READ: 'true', GATE_IB_PLATFORM: 'true', IB_FULL_ACCESS_EMAILS: `${mail(owner)},${mail(other)}` });
    db = require('../models/db');
    await db('technicians').insert([owner, other].map((id) => ({ id, name: 'Synthetic owner', email: mail(id), role: 'admin', active: true, auth_token_version: 1 })));
    const express = require('express');
    const app = express();
    const mcpAdmin = require('../routes/mcp-admin');
    app.use('/api/mcp-admin', ...mcpAdmin.mcpAdminPreParsers);
    app.use(express.json());
    app.use('/api/mcp-admin', mcpAdmin);
    app.use('/api/admin/claude-access', require('../routes/admin-claude-access'));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
    [first, second, stranger] = [await makeKey(owner, 'Account one'), await makeKey(owner, 'Account two'), await makeKey(other, 'Someone else')];
  }, 60000);
  beforeEach(() => db('chat_notes').whereIn('technician_id', [owner, other]).del());
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    await db('audit_log').whereIn('actor_id', [owner, other]).del().catch(() => {});
    await db('technicians').whereIn('id', [owner, other]).del();
    await db.destroy();
    process.env = originalEnv;
  });

  test('a note saved with one key is read whole with the other, by the words he says', async () => {
    expect(await save(NOTE)).toMatchObject({ saved: true, version: 1 });
    for (const words of ['continue the kite page work', 'KITES', 'order form']) {
      expect((await find({ words })).notes).toEqual([{ ...NOTE, asks: [], version: 1, saved_at: expect.any(String) }]);
    }
    expect((await find({})).open_work).toEqual([expect.objectContaining({ name: 'Kite page' })]);
  });

  test("a chat's address is kept as its id, and a private link is never kept", async () => {
    const link = 'https://example.com/r/Zk3Qw9Lx7Tp2Vb8Nc4Rm';
    const answer = await save({ ...NOTE, done: `See ${link}`, links: [`https://claude.ai/code/${CHAT}`] });
    expect(answer.next).toContain('was taken out');
    expect((await find({ words: 'kite' })).notes[0]).toMatchObject({ done: 'See [private link removed]', links: [CHAT] });
    expect(JSON.stringify(await db('chat_notes').where({ technician_id: owner }))).not.toContain(link);
  });

  test('another chat takes it over, and the first one cannot write over that', async () => {
    await save(NOTE);
    expect(await save({ ...NOTE, name: 'kite  PAGE', done: 'The form too', version: 1 }, second)).toMatchObject({ saved: true, version: 2 });
    const late = await save({ ...NOTE, done: 'Old news', version: 1 });
    expect(late).toMatchObject({ saved: false, note: { version: 2, done: 'The form too' } });
    expect(await save({ ...NOTE, goal: 'Other work with the same name' })).toMatchObject({ saved: false });
    expect((await find({ words: 'kite' })).notes).toEqual([expect.objectContaining({ version: 2, done: 'The form too' })]);
  });

  test('of chats that save at the same moment, one wins and the others hear it', async () => {
    const all = await Promise.all([1, 2, 3, 4].map((n) => save({ ...NOTE, done: `Chat ${n}` }, n % 2 ? first : second)));
    expect(all.filter(({ saved }) => saved)).toHaveLength(1);
    expect(all.filter(({ saved, note }) => !saved && note.version === 1)).toHaveLength(3);
  });

  test('a bad save loses nothing, and old versions end at twenty', async () => {
    await save(NOTE);
    await save({ ...NOTE, done: '', next: 'x', version: 1 });
    expect((await find({ name: 'Kite page', version: 1 })).notes[0].done).toBe(NOTE.done);
    for (let version = 2; version < 23; version += 1) await save({ ...NOTE, version });
    expect(await db('chat_notes').where({ technician_id: owner }).min('version as low').max('version as high').first()).toEqual({ low: 4, high: 23 });
    expect((await find({ name: 'Kite page', version: 1 })).notes).toEqual([]);
  });

  test('two that fit are both shown, a weaker fit is only named, and no fit names the open work', async () => {
    await save(NOTE);
    await save({ ...NOTE, name: 'Kite photos', goal: 'Pictures of the page', done: '', links: [] });
    await save({ ...NOTE, name: 'Boat sale', goal: 'One page for boats', done: '', links: [] });
    const both = await find({ words: 'continue the kite page' });
    expect(names(both)).toEqual(['Kite page', 'Kite photos']);
    expect(both.also).toEqual([expect.objectContaining({ name: 'Boat sale' })]);
    const none = await find({ words: 'submarine' });
    expect(none.notes).toEqual([]);
    expect(none.open_work).toHaveLength(3);
  });

  test('finished work leaves the open list and is still found', async () => {
    await save(NOTE);
    expect(await save({ name: NOTE.name, goal: NOTE.goal, finished: true, version: 1 })).toMatchObject({ saved: true });
    expect((await find({})).open_work).toEqual([]);
    expect((await find({ words: 'kite' })).notes[0].finished).toBe(true);
  });

  const asked = (what, state = 'open', said = '') => ({ kind: 'asked_for', what, state, said });
  const question = (what, state = 'open', said = '') => ({ kind: 'question', what, state, said });

  test('each thing he asked for stays on the list, also when a save leaves it out', async () => {
    await save({ ...NOTE, asks: [asked('A red kite'), asked('A free string')] });
    expect(await save({ ...NOTE, version: 1, asks: [asked('a red  kite!', 'live', 'Saw it on the page')] })).toMatchObject({ saved: true, version: 2 });
    await save({ ...NOTE, version: 2 });
    expect((await find({ name: 'Kite page' })).notes[0].asks).toEqual([asked('a red  kite!', 'live', 'Saw it on the page'), asked('A free string')]);
    expect(names(await find({ words: 'free string' }))).toEqual(['Kite page']);
  });

  test('work is not finished while a line is open or only built', async () => {
    await save({ ...NOTE, asks: [asked('A red kite'), question('Which blue for the kite tail?')] });
    const early = await save({ ...NOTE, finished: true, version: 1, asks: [asked('A red kite', 'built')] });
    expect(early).toMatchObject({ saved: false, still_open: [asked('A red kite', 'built'), question('Which blue for the kite tail?')] });
    expect((await find({ name: 'Kite page' })).notes[0]).toMatchObject({ version: 1, finished: false, asks: [asked('A red kite'), expect.anything()] });
    expect(await save({ ...NOTE, finished: true, version: 1, asks: [asked('A red kite', 'dropped', 'Forget the red one'), question('Which blue for the kite tail?', 'answered', 'Navy')] })).toMatchObject({ saved: true, version: 2 });
  });

  test('a question he had in another chat comes back with his words, and never one of another owner', async () => {
    await save({ ...NOTE, asks: [question('Which blue do you want for the kite tail?', 'answered', 'Navy'), question('Should the shop open on Sunday mornings?')] });
    const again = await save({ ...NOTE, name: 'Kite flyer', links: [], asks: [question('Which blue should the tail of the kite be?')] }, second);
    expect(again).toMatchObject({ saved: true, asked_before: [{ question: 'Which blue do you want for the kite tail?', state: 'answered', his_words: 'Navy', note: 'Kite page', links: NOTE.links }] });
    expect(again.asked_before).toHaveLength(1);
    expect((await save({ ...NOTE, name: 'Kite price', asks: [question('What does a kite cost?')] })).asked_before).toBeUndefined();
    expect((await save({ ...NOTE, name: 'Kite flyer', asks: [question('Which blue should the tail of the kite be?')] }, stranger)).asked_before).toBeUndefined();
  });

  test("the chat he answered in is kept as its id", async () => {
    await save({ ...NOTE, asks: [question('Which blue?', 'answered', `Navy, in https://claude.ai/code/${CHAT}`)] });
    expect((await find({ name: 'Kite page' })).notes[0].asks).toEqual([question('Which blue?', 'answered', `Navy, in ${CHAT}`)]);
  });

  test('five full notes still fit in one answer, and a list that grows too long is refused until it is shortened', async () => {
    const lines = (from, count) => Array.from({ length: count }, (_, i) => asked(`Kite ${from + i} ${'w'.repeat(280)}`, 'live', 's'.repeat(600)));
    const full = { ...NOTE, goal: 'g'.repeat(600), done: 'd'.repeat(4000), next: 'n'.repeat(2000), waits_on_him: 'w'.repeat(1000), links: Array.from({ length: 12 }, () => 'l'.repeat(300)) };
    for (const one of ['a', 'b', 'c', 'd', 'e']) expect(await save({ ...full, name: `Kite ${one}`, asks: lines(0, 30) })).toMatchObject({ saved: true });
    expect((await find({ words: 'kite' })).notes).toHaveLength(5);
    expect(await use(first, 'save_note', { ...full, name: 'Kite a', version: 1, asks: lines(30, 10) })).toMatchObject({ code: 'invalid_input' });
    expect((await find({ name: 'Kite a' })).notes[0]).toMatchObject({ version: 1, asks: { length: 30 } });
    expect(await save({ ...full, name: 'Kite a', version: 1, asks: lines(0, 30).map((line) => ({ ...line, said: 'Seen' })) })).toMatchObject({ saved: true, version: 2 });
    expect(await save({ ...full, name: 'Kite a', version: 2, asks: lines(30, 10) })).toMatchObject({ saved: true, version: 3 });
  });

  test.each([
    [{ kind: 'asked_for', what: 'A kite', state: 'answered', said: 'x' }], [{ kind: 'asked_for', what: 'A kite', state: 'live' }], [{ kind: 'question', what: '?!', state: 'open' }],
    [{ kind: 'question', what: 'A kite?', state: 'answered', said: ' ' }], [{ kind: 'wish', what: 'A kite', state: 'open' }], [{ kind: 'asked_for', what: 'x'.repeat(301), state: 'open' }],
  ])('a line that is not said right is refused: %j', async (line) => {
    expect((await use(first, 'save_note', { ...NOTE, asks: [line] })).code).toBe('invalid_input');
    expect(await db('chat_notes').where({ technician_id: owner })).toEqual([]);
  });

  test('a note that is not said right is refused and nothing is kept', async () => {
    for (const bad of [{ name: '...' }, { goal: ' ' }, { next: '' }, { done: 'x'.repeat(4001) }, { done: 5 }, { links: 'x' }, { links: ['x'.repeat(301)] }, { version: 1.5 }, { version: '1' }, { version: -1 }]) {
      expect(await use(first, 'save_note', { ...NOTE, ...bad })).toMatchObject({ code: 'invalid_input' });
    }
    expect(await save({ ...NOTE, version: 3 })).toMatchObject({ saved: false, note: null });
    expect(await use(first, 'find_notes', { name: 'Kite page', version: 'x' })).toMatchObject({ code: 'invalid_input' });
    expect(await db('chat_notes').where({ technician_id: owner })).toEqual([]);
  });

  test("nobody else's key finds it, and a key that may not make changes has neither tool", async () => {
    await save(NOTE);
    expect(await find({ words: 'kite' }, stranger)).toMatchObject({ notes: [], open_work: [] });
    expect((await find({ name: 'Kite page' }, stranger)).notes).toEqual([]);
    await send('PUT', '/api/admin/claude-access', staff(owner), { changes: false });
    for (const tool of ['save_note', 'find_notes']) expect(await use(first, tool, NOTE)).toEqual({ error: `unknown tool: ${tool}` });
    await send('PUT', '/api/admin/claude-access', staff(owner), { changes: true });
  });
});
