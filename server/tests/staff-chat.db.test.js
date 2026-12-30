// Message office (GATE_OFFICE_CHAT): who can read and write a technician's thread, over the real routes and a real database.
// Synthetic staff and visits, removed afterwards; self-skips without DATABASE_URL.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUsers: jest.fn(async () => ({})) }));
jest.mock('../services/photos', () => ({
  putPhotoBuffer: jest.fn(async () => {}), deletePhoto: jest.fn(async () => {}), getViewUrl: jest.fn(async (key) => `https://photos.test/${key}`),
}));
jest.mock('../middleware/admin-auth', () => {
  const pass = (req, res, next) => next();
  return {
    adminAuthenticate: (req, res, next) => {
      const staff = global.staffChatLogin;
      Object.assign(req, { technician: staff, technicianId: staff.id, techRole: staff.role });
      next();
    },
    requireTechOrAdmin: pass,
    requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  };
});

const crypto = require('crypto');
const { testPhone } = require('./helpers/test-phone');
const express = require('express');
const { technicianMayReach } = require('../middleware/technician-scope');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex');

test('a technician reaches only his own Message office routes', () => {
  const id = crypto.randomUUID();
  expect(technicianMayReach('GET', '/api/tech/office-chat')).toBe(true);
  expect(technicianMayReach('POST', '/api/tech/office-chat')).toBe(true);
  expect(technicianMayReach('POST', `/api/tech/office-chat/${id}/got-it`)).toBe(true);
  expect(technicianMayReach('DELETE', '/api/tech/office-chat')).toBe(false);
  expect(technicianMayReach('GET', '/api/admin/staff-chat/threads')).toBe(false);
});

describeDb('Message office', () => {
  const push = require('../services/push-notifications');
  const photos = require('../services/photos');
  const app = express();
  const saved = { gate: process.env.GATE_OFFICE_CHAT, emails: process.env.IB_FULL_ACCESS_EMAILS };
  const tag = crypto.randomUUID().slice(0, 8);
  const staff = {};
  let db;
  let customerId;
  let visitId;
  let propertyId;

  let server;
  const call = async (who, method, path, body) => {
    global.staffChatLogin = staff[who];
    const json = body && !(body instanceof FormData);
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, body: json ? JSON.stringify(body) : body, headers: json ? { 'Content-Type': 'application/json' } : {},
    });
    return { status: res.status, body: await res.json() };
  };
  const get = (who, path) => call(who, 'GET', path);
  const form = (fields, files = []) => {
    const data = new FormData();
    Object.entries({ clientId: crypto.randomUUID(), body: 'Side gate is locked', ...fields }).forEach(([key, value]) => data.append(key, value));
    files.forEach((file) => data.append('photos', new Blob([file.bytes || PNG], { type: file.type || file }), 'photo'));
    return data;
  };
  const ask = (who, fields, files) => call(who, 'POST', '/api/tech/office-chat', form(fields, files));
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 50); });

  beforeAll(async () => {
    db = require('../models/db');
    app.use(express.json());
    app.use('/api/tech/office-chat', require('../routes/tech-office-chat'));
    app.use('/api/admin/staff-chat', require('../routes/admin-staff-chat'));
    app.use((err, req, res, _next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    for (const [who, role] of [['tech', 'technician'], ['other', 'technician'], ['owner', 'admin'], ['office', 'admin']]) {
      [staff[who]] = await db('technicians').insert({ name: `${who} Tester`, role, email: `${who}-${tag}@staff.test`, active: true }).returning('*');
    }
    process.env.IB_FULL_ACCESS_EMAILS = staff.owner.email;
    [{ id: customerId }] = await db('customers').insert({ first_name: 'Dana', last_name: 'Sample', phone: testPhone() }).returning('id');
    [{ id: propertyId }] = await db('customer_properties').insert({ customer_id: customerId }).returning('id');
    [{ id: visitId }] = await db('scheduled_services').insert({
      customer_id: customerId, technician_id: staff.tech.id, scheduled_date: '2030-01-07', service_type: 'Test visit', status: 'pending',
      property_id: propertyId, window_start: '09:30',
    }).returning('id');
  });
  beforeEach(() => { process.env.GATE_OFFICE_CHAT = 'true'; jest.clearAllMocks(); });
  afterEach(async () => { await settle(); await db('staff_chat_messages').whereIn('technician_id', Object.values(staff).map((s) => s.id)).del(); });
  afterAll(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    await db('scheduled_services').where({ id: visitId }).del();
    await db('customers').where({ id: customerId }).del();
    await db('technicians').whereIn('id', Object.values(staff).map((s) => s.id)).del();
    for (const [key, value] of [['GATE_OFFICE_CHAT', saved.gate], ['IB_FULL_ACCESS_EMAILS', saved.emails]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await db.destroy();
  });

  test('gate off: both reads say off, and every write is refused', async () => {
    delete process.env.GATE_OFFICE_CHAT;
    expect((await get('tech', '/api/tech/office-chat')).body).toEqual({ enabled: false });
    expect((await ask('tech')).status).toBe(404);
    expect((await get('owner', '/api/admin/staff-chat/threads')).body).toEqual({ enabled: false, threads: [] });
    expect((await get('owner', `/api/admin/staff-chat/threads/${staff.tech.id}`)).status).toBe(404);
  });

  test('a question reaches the owner alone, with its stop and photo', async () => {
    const sent = await ask('tech', { stopKey: `row:${visitId}` }, ['image/png']);
    expect(sent.status).toBe(201);
    expect(sent.body.message).toMatchObject({ sender: 'technician', body: 'Side gate is locked', visitLabel: 'Dana Sample' });
    expect(sent.body.message.photos[0].url).toContain(`staff-chat/${staff.tech.id}/`);
    await settle();
    expect(push.sendToAdminUsers).toHaveBeenCalledTimes(1);
    const [ids, notice] = push.sendToAdminUsers.mock.calls[0];
    expect(ids).toEqual([staff.owner.id]);
    expect(notice).toMatchObject({ title: 'tech Tester · Dana Sample', body: 'Side gate is locked' });

    const { threads } = (await get('owner', '/api/admin/staff-chat/threads')).body;
    expect(threads.find((t) => t.technicianId === staff.tech.id)).toMatchObject({ unread: 1, needsReply: true });
    expect((await get('office', '/api/admin/staff-chat/threads')).body).toEqual({ enabled: false, threads: [] });
    expect((await get('office', `/api/admin/staff-chat/threads/${staff.tech.id}`)).status).toBe(403);
    expect((await call('office', 'POST', `/api/admin/staff-chat/threads/${staff.tech.id}/reply`, form())).status).toBe(403);
    expect((await get('other', '/api/tech/office-chat')).body.messages).toEqual([]);
  });

  test('a resend with the same id is one message, one photo and one alert', async () => {
    const clientId = crypto.randomUUID();
    const send = () => ask('tech', { clientId }, ['image/png']);
    const first = await send();
    const second = await send();
    await settle();
    expect(second.body.message.id).toBe(first.body.message.id);
    expect(photos.putPhotoBuffer).toHaveBeenCalledTimes(1);
    expect(push.sendToAdminUsers).toHaveBeenCalledTimes(1);
    expect((await ask('other', { clientId })).status).toBe(409);
  });

  test('two copies of one send at the same time keep one set of photos', async () => {
    const clientId = crypto.randomUUID();
    // Both uploads must be under way before either message is saved.
    let started = 0;
    let release;
    const both = new Promise((resolve) => { release = resolve; });
    photos.putPhotoBuffer.mockImplementation(async () => { started += 1; if (started === 2) release(); await both; });
    const [first, second] = await Promise.all([1, 2].map(() => ask('tech', { clientId }, ['image/png'])));
    photos.putPhotoBuffer.mockImplementation(async () => {});
    expect(second.body.message.id).toBe(first.body.message.id);
    const stored = photos.putPhotoBuffer.mock.calls.map(([key]) => key);
    const deleted = photos.deletePhoto.mock.calls.map(([key]) => key);
    const kept = (await db('staff_chat_messages').where({ client_id: clientId }).first()).photos.map((photo) => photo.key);
    expect([...deleted, ...kept].sort()).toEqual(stored.sort());
    expect(kept).toHaveLength(1);
  });

  test('when one photo fails to upload, the others are deleted and nothing is saved', async () => {
    photos.putPhotoBuffer.mockRejectedValueOnce(new Error('storage down'));
    expect((await ask('tech', {}, ['image/png', 'image/png'])).status).toBe(500);
    expect(photos.deletePhoto).toHaveBeenCalledTimes(2);
    expect((await get('tech', '/api/tech/office-chat')).body.messages).toEqual([]);
  });

  test('a driveway stop carries its customer, for its own technician only', async () => {
    const stopKey = `driveway:${customerId}:${propertyId}:2030-01-07:570`;
    expect((await ask('tech', { stopKey })).body.message.visitLabel).toBe('Dana Sample');
    expect((await ask('other', { stopKey })).body.message.visitLabel).toBeNull();
    expect((await ask('tech', { stopKey: `driveway:${customerId}:${propertyId}:2030-01-07:x` })).body.message.visitLabel).toBeNull();
  });

  test('an answer alerts the technician, Got it shows to the owner, and only his own tap counts', async () => {
    const question = (await ask('tech')).body.message;
    const url = `/api/admin/staff-chat/threads/${staff.tech.id}`;
    expect((await call('owner', 'POST', `${url}/read`, { messageIds: [question.id] })).status).toBe(200);
    const answer = await call('owner', 'POST', `${url}/reply`, form({ body: 'Ring the bell', replyToId: question.id }));
    expect(answer.status).toBe(201);
    await settle();
    const [ids, notice] = push.sendToAdminUsers.mock.calls.at(-1);
    expect(ids).toEqual([staff.tech.id]);
    expect(notice.title).toBe('Office answered');
    expect((await get('owner', '/api/admin/staff-chat/threads')).body.threads.find((t) => t.technicianId === staff.tech.id))
      .toMatchObject({ unread: 0, needsReply: false });

    expect((await call('other', 'POST', `/api/tech/office-chat/${answer.body.message.id}/got-it`)).status).toBe(404);
    expect((await call('tech', 'POST', `/api/tech/office-chat/${answer.body.message.id}/got-it`)).status).toBe(200);
    const { messages } = (await get('owner', url)).body;
    expect(messages.at(-1).gotItAt).toBeTruthy();
  });

  const message = (who, technicianId, fields, files) => call(who, 'POST', `/api/admin/staff-chat/threads/${technicianId}/message`,
    form({ technicianName: Object.values(staff).find((s) => s.id === technicianId)?.name || '', ...fields }, files));
  const listed = async () => (await get('owner', '/api/admin/staff-chat/threads')).body;
  const threadOf = async (id) => (await listed()).threads.find((t) => t.technicianId === id);

  test('the office writes first: one alert to that technician, nothing waiting, then Got it and a talk back', async () => {
    const url = `/api/admin/staff-chat/threads/${staff.tech.id}`;
    expect((await listed()).technicians).toContainEqual({ id: staff.tech.id, name: 'tech Tester' });
    expect((await get('owner', url)).body).toEqual({ technician: { id: staff.tech.id, name: 'tech Tester', canMessage: true }, messages: [] });

    const fields = { clientId: crypto.randomUUID(), body: 'Truck wash at 4' };
    const sent = await message('owner', staff.tech.id, fields, ['image/png']);
    expect(sent.status).toBe(201);
    expect(sent.body.message).toMatchObject({ sender: 'owner', body: 'Truck wash at 4', replyToId: null, gotItAt: null });
    expect(sent.body.message.photos).toHaveLength(1);
    expect((await message('owner', staff.tech.id, fields, ['image/png'])).body.message.id).toBe(sent.body.message.id);
    await settle();
    expect(push.sendToAdminUsers).toHaveBeenCalledTimes(1);
    expect(push.sendToAdminUsers.mock.calls[0]).toEqual([[staff.tech.id], expect.objectContaining({
      title: 'Message from the office', body: 'Truck wash at 4', alertRef: { source: 'chat', ids: [sent.body.message.id] },
    })]);
    expect(await threadOf(staff.tech.id)).toMatchObject({ unread: 0, needsReply: false, snippet: 'Truck wash at 4' });
    expect((await get('other', '/api/tech/office-chat')).body.messages).toEqual([]);

    expect((await get('tech', '/api/tech/office-chat')).body.messages.map((m) => m.id)).toEqual([sent.body.message.id]);
    expect((await call('tech', 'POST', `/api/tech/office-chat/${sent.body.message.id}/got-it`)).status).toBe(200);
    expect((await get('owner', url)).body.messages[0].gotItAt).toBeTruthy();
    await ask('tech', { body: 'On my way' });
    expect(await threadOf(staff.tech.id)).toMatchObject({ unread: 1, needsReply: true });
  });

  test('a new message leaves an open question open, and goes through once every question is answered', async () => {
    const question = (await ask('tech')).body.message;
    expect((await message('owner', staff.tech.id, { body: 'Truck wash at 4' })).body.message.replyToId).toBeNull();
    expect((await threadOf(staff.tech.id)).needsReply).toBe(true);
    await call('owner', 'POST', `/api/admin/staff-chat/threads/${staff.tech.id}/reply`, form({ replyToId: question.id }));
    expect((await message('owner', staff.tech.id, { body: 'Thanks' })).status).toBe(201);
    expect((await threadOf(staff.tech.id)).needsReply).toBe(false);
  });

  test('only the owner writes first, and only to an active technician', async () => {
    expect((await message('office', staff.tech.id)).status).toBe(403);
    expect((await message('owner', staff.office.id)).body.error).toBe('Only an active technician can get a new message.');
    expect((await message('owner', crypto.randomUUID())).status).toBe(409);
    expect((await message('owner', 'not-an-id')).status).toBe(404);
    await ask('other');
    await db('technicians').where({ id: staff.other.id }).update({ active: false });
    try {
      expect((await message('owner', staff.other.id)).status).toBe(409);
      expect((await listed()).technicians.map((t) => t.id)).toContain(staff.tech.id);
      expect((await listed()).technicians.map((t) => t.id)).not.toContain(staff.other.id);
      // The old thread still opens; a technician who has left and never wrote has none.
      expect((await get('owner', `/api/admin/staff-chat/threads/${staff.other.id}`)).body.technician.canMessage).toBe(false);
      await db('staff_chat_messages').where({ technician_id: staff.other.id }).del();
      expect((await get('owner', `/api/admin/staff-chat/threads/${staff.other.id}`)).status).toBe(404);
    } finally {
      await db('technicians').where({ id: staff.other.id }).update({ active: true });
    }
    expect(push.sendToAdminUsers.mock.calls.flatMap(([ids]) => ids)).toEqual([staff.owner.id]);
    delete process.env.GATE_OFFICE_CHAT;
    expect((await message('owner', staff.tech.id)).status).toBe(404);
  });

  test('a first message is refused when the staff record went to a new person after the thread was opened', async () => {
    const { id, name } = staff.tech;
    await db('technicians').where({ id }).update({ name: 'New Person' });
    try {
      expect((await message('owner', id)).body.error).toMatch(/staff record just changed/);
      expect((await message('owner', id, { technicianName: '' })).status).toBe(409);
      expect(await db('staff_chat_messages').where({ technician_id: id })).toEqual([]);
      expect((await message('owner', id, { technicianName: 'New Person' })).status).toBe(201);
    } finally {
      await db('technicians').where({ id }).update({ name });
    }
  });

  test('an answer keeps the question it was written for, and a newer question still needs a reply', async () => {
    const url = `/api/admin/staff-chat/threads/${staff.tech.id}`;
    const reply = (replyToId) => call('owner', 'POST', `${url}/reply`, form({ body: 'Ring the bell', replyToId }));
    const needsReply = async () => (await get('owner', '/api/admin/staff-chat/threads')).body.threads.find((t) => t.technicianId === staff.tech.id).needsReply;
    const first = (await ask('tech')).body.message;
    const second = (await ask('tech', { body: 'Dog in the yard' })).body.message;
    const answer = (await reply(first.id)).body.message;
    expect(answer.replyToId).toBe(first.id);
    expect((await get('tech', '/api/tech/office-chat')).body.messages.at(-1).replyToId).toBe(first.id);
    expect(await needsReply()).toBe(true);
    await reply(second.id);
    expect(await needsReply()).toBe(false);
  });

  test('answers saved before the column get the question they came after, and named ones keep theirs', async () => {
    const first = (await ask('tech')).body.message;
    const url = `/api/admin/staff-chat/threads/${staff.tech.id}`;
    const reply = async () => (await call('owner', 'POST', `${url}/reply`, form({ replyToId: first.id }))).body.message.id;
    const old = await reply();
    await db('staff_chat_messages').where({ id: old }).update({ reply_to_id: null });
    await ask('tech');
    const named = await reply();
    await require('../models/migrations/20261222164000_staff_chat_reply_to_backfill').up(db);
    expect(await db('staff_chat_messages').whereIn('id', [old, named]).pluck('reply_to_id')).toEqual([first.id, first.id]);
  });

  test('a thread opens with its newest 200 messages, and earlier ones on request', async () => {
    const row = (i) => ({ technician_id: staff.tech.id, sender: 'technician', sender_id: staff.tech.id, client_id: crypto.randomUUID(), body: `n${i}`, created_at: new Date(Date.now() - (300 - i) * 1000) });
    await db('staff_chat_messages').insert(Array.from({ length: 205 }, (_, i) => row(i)));
    const url = `/api/admin/staff-chat/threads/${staff.tech.id}`;
    const bodies = async (query) => (await get('owner', `${url}${query}`)).body.messages.map((message) => message.body);
    expect((await bodies(''))[0]).toBe('n5');
    expect((await bodies('?limit=x'))).toHaveLength(200);
    const all = (await get('owner', `${url}?limit=400`)).body.messages;
    expect(all).toHaveLength(205);
    await call('owner', 'POST', `${url}/read`, { messageIds: all.map((message) => message.id) });
    expect((await get('owner', '/api/admin/staff-chat/threads')).body.threads.find((t) => t.technicianId === staff.tech.id).unread).toBe(0);
  });

  test('a badly formed or foreign reply is refused in plain words', async () => {
    const mine = (await ask('tech')).body.message;
    const theirs = (await ask('other')).body.message;
    const reply = (technicianId, replyToId) => call('owner', 'POST', `/api/admin/staff-chat/threads/${technicianId}/reply`, form(replyToId ? { replyToId } : {}));
    for (const [technicianId, replyToId, status] of [['not-an-id', mine.id, 400], [staff.tech.id, 'x', 400], [staff.tech.id, null, 400], [staff.tech.id, theirs.id, 404]]) {
      const refused = await reply(technicianId, replyToId);
      expect(refused.status).toBe(status);
      expect(refused.body.error).toMatch(/Go back and open/);
    }
  });

  test('Read and Got it cover only the messages that were on screen', async () => {
    const url = `/api/admin/staff-chat/threads/${staff.tech.id}`;
    const seen = (await ask('tech')).body.message;
    const answer = (await call('owner', 'POST', `${url}/reply`, form({ replyToId: seen.id }))).body.message;
    // Saved after the screen was drawn, with an earlier time on them: a slower save.
    const late = { technician_id: staff.tech.id, body: 'Late', created_at: new Date(Date.now() - 60000) };
    const [question, reply] = await db('staff_chat_messages').insert([
      { ...late, sender: 'technician', sender_id: staff.tech.id, client_id: crypto.randomUUID() },
      { ...late, sender: 'owner', sender_id: staff.owner.id, client_id: crypto.randomUUID(), reply_to_id: seen.id },
    ]).returning('id');
    expect((await call('owner', 'POST', `${url}/read`, { messageIds: [seen.id] })).status).toBe(200);
    expect((await call('tech', 'POST', `/api/tech/office-chat/${answer.id}/got-it`)).status).toBe(200);
    const rows = await db('staff_chat_messages').where({ technician_id: staff.tech.id });
    const row = (id) => rows.find((r) => r.id === id);
    expect([row(seen.id).read_at, row(answer.id).acked_at].every(Boolean)).toBe(true);
    expect([row(question.id).read_at, row(reply.id).acked_at]).toEqual([null, null]);
    expect((await call('owner', 'POST', `${url}/read`, { messageIds: ['x'] })).status).toBe(404);
  });

  test("another technician's stop is left off, and the question still goes", async () => {
    const sent = await ask('other', { stopKey: `row:${visitId}` });
    expect(sent.status).toBe(201);
    expect(sent.body.message.visitLabel).toBeNull();
  });

  test.each([
    ['called off', () => ({ status: 'cancelled' })],
    ['given to another technician', () => ({ technician_id: staff.other.id })],
    ['older than the technician access window', () => ({ scheduled_date: '2020-01-06' })],
  ])("a visit %s: its customer's name leaves the technician's thread, and the owner keeps it", async (_case, change) => {
    const clientId = crypto.randomUUID();
    const stopKey = `row:${visitId}`;
    const thread = async (who, url) => (await get(who, url)).body.messages.map((message) => message.visitLabel);
    expect((await ask('tech', { clientId, stopKey })).body.message.visitLabel).toBe('Dana Sample');
    expect(await thread('tech', '/api/tech/office-chat')).toEqual(['Dana Sample']);

    await db('scheduled_services').where({ id: visitId }).update(change());
    try {
      expect(await thread('tech', '/api/tech/office-chat')).toEqual([null]);
      // A resend answers with the saved message under the same rule, and a new question from that stop goes without it.
      expect((await ask('tech', { clientId, stopKey })).body.message.visitLabel).toBeNull();
      expect((await ask('tech', { stopKey })).body.message.visitLabel).toBeNull();
      expect(await thread('owner', `/api/admin/staff-chat/threads/${staff.tech.id}`)).toEqual(['Dana Sample', null]);
    } finally {
      await db('scheduled_services').where({ id: visitId }).update({ status: 'pending', technician_id: staff.tech.id, scheduled_date: '2030-01-07' });
    }
  });

  test.each([
    ['from the technician', () => ask('tech', {}, ['image/png'])],
    ['from the office', (id) => message('owner', id, {}, ['image/png'])],
  ])('a message %s sent while the staff row is being given to a new person is not saved for that person', async (_from, send) => {
    const { id, name } = staff.tech;
    // As a rename does: lock the row, then change who it is. The message's photo is already uploaded.
    const rename = await db.transaction();
    await rename('technicians').where({ id }).forUpdate().first('id');
    const sending = send(id);
    try {
      while (!photos.putPhotoBuffer.mock.calls.length) await settle();
      await settle();
      await rename('technicians').where({ id }).update({ name: 'New Person' });
      await rename.commit();
      expect((await sending).status).toBe(409);
      expect(photos.deletePhoto).toHaveBeenCalledTimes(1);
      expect(await db('staff_chat_messages').where({ technician_id: id })).toEqual([]);
    } finally {
      if (!rename.isCompleted()) await rename.rollback();
      await sending;
      await db('technicians').where({ id }).update({ name });
    }
  });

  test('an empty message, a non-photo and a fifth photo are refused in plain words', async () => {
    expect((await ask('tech', { body: '  ' })).body.error).toBe('Type a message or add a photo.');
    // The bytes decide, not the type the upload claims.
    const page = Buffer.from('<html><script>alert(1)</script></html>');
    expect((await ask('tech', {}, [{ bytes: page, type: 'image/png' }])).status).toBe(415);
    expect(photos.putPhotoBuffer).not.toHaveBeenCalled();
    expect((await ask('tech', {}, ['application/pdf'])).status).toBe(201);
    expect(photos.putPhotoBuffer).toHaveBeenCalledWith(expect.stringMatching(/\.png$/), PNG, 'image/png');
    expect((await ask('tech', {}, Array(5).fill('image/png'))).body.error).toBe('A message holds up to 4 photos.');
  });
});
