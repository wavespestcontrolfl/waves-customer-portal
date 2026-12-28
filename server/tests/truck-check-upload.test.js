// A truck check with pictures reaches the service with its answers and each picture under the line it shows.
const express = require('express');
const upload = require('../middleware/truck-check-upload');

let server;
let url;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.post('/check', upload, (req, res) => res.json({ body: req.body, photos: [...req.checkPhotos].map(([line, files]) => [line, files.map((f) => f.originalname)]) }));
  server = app.listen(0, '127.0.0.1', () => { url = `http://127.0.0.1:${server.address().port}/check`; done(); });
});
afterAll((done) => { server.close(done); });

async function send(check, photos) {
  const form = new FormData();
  form.append('check', check);
  photos.forEach(([line, name]) => form.append(`photos:${line}`, new Blob([Buffer.from([0xff, 0xd8, 0xff])]), name));
  const res = await fetch(url, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() };
}

test('reads the answers and files the pictures by line', async () => {
  const { body } = await send(JSON.stringify({ truck: [{ part: 'lights' }] }), [['lights', 'a.jpg'], ['lights', 'b.jpg'], ['item-1', 'c.jpg']]);
  expect(body).toEqual({ body: { truck: [{ part: 'lights' }] }, photos: [['lights', ['a.jpg', 'b.jpg']], ['item-1', ['c.jpg']]] });
});

test('passes a check without pictures through', async () => {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ results: [] }) });
  expect(await res.json()).toEqual({ body: { results: [] }, photos: [] });
});

test('refuses answers it cannot read and too many pictures', async () => {
  expect((await send('{', [])).status).toBe(400);
  const many = await send('{}', Array.from({ length: 17 }, (_, i) => ['lights', `${i}.jpg`]));
  expect(many).toEqual({ status: 400, body: { error: 'A truck check holds up to 16 photos.' } });
});
