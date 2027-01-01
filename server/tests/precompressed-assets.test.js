const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const { precompressedAssets } = require('../middleware/precompressed-assets');

const CODE = `export const words = ${JSON.stringify('waves '.repeat(400))};\n`;
let root;
let server;

// http.request, not fetch: fetch unpacks the answer and hides how it was sent.
function ask(file, { method = 'GET', ...headers } = {}) {
  return new Promise((resolve, reject) => {
    http.request({ port: server.address().port, path: file, method, headers }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject).end();
  });
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'precompressed-'));
  fs.mkdirSync(path.join(root, 'assets/pdfjs-1'), { recursive: true });
  for (const name of ['page-a1.js', 'page-a1.css', 'pdfjs-1/reader.js', 'plain-b2.js', 'gone-c3.js']) fs.writeFileSync(path.join(root, 'assets', name), CODE);
  for (const name of ['page-a1.js', 'page-a1.css', 'pdfjs-1/reader.js', 'gone-c3.js']) fs.writeFileSync(path.join(root, 'assets', `${name}.br`), zlib.brotliCompressSync(CODE));
  const app = express();
  app.use(precompressedAssets(root));
  app.use(express.static(root, { maxAge: '1y', immutable: true }));
  fs.rmSync(path.join(root, 'assets/gone-c3.js.br'));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

test.each(['/assets/page-a1.js', '/assets/page-a1.css', '/assets/pdfjs-1/reader.js'])('%s goes out as its compressed copy, with the type and cache time it has without one', async (file) => {
  const plain = await ask(file);
  const sent = await ask(file, { 'Accept-Encoding': 'gzip, deflate, br, zstd' });
  expect(sent.headers['content-encoding']).toBe('br');
  expect(zlib.brotliDecompressSync(sent.body).toString()).toBe(CODE);
  expect(plain.headers['content-encoding']).toBeUndefined();
  expect(plain.body.toString()).toBe(CODE);
  for (const name of ['content-type', 'cache-control', 'vary']) expect(sent.headers[name].toLowerCase()).toBe(plain.headers[name].toLowerCase());
  expect(sent.headers.vary).toMatch(/Accept-Encoding/);
  expect(sent.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  expect(sent.headers.etag).not.toBe(plain.headers.etag);
});

test('a HEAD says the same and sends nothing', async () => {
  const sent = await ask('/assets/page-a1.js', { method: 'HEAD', 'Accept-Encoding': 'br' });
  expect([sent.status, sent.headers['content-encoding'], sent.body.length]).toEqual([200, 'br', 0]);
});

test.each([
  ['a browser that reads only gzip', '/assets/page-a1.js', { 'Accept-Encoding': 'gzip' }],
  ['a browser that refuses it', '/assets/page-a1.js', { 'Accept-Encoding': 'br;q=0, gzip' }],
  ['a file with no compressed copy', '/assets/plain-b2.js', { 'Accept-Encoding': 'br' }],
  ['a compressed copy that is gone', '/assets/gone-c3.js', { 'Accept-Encoding': 'br' }],
])('%s gets the plain file', async (_who, file, headers) => {
  const sent = await ask(file, headers);
  expect([sent.status, sent.headers['content-encoding'], sent.body.toString()]).toEqual([200, undefined, CODE]);
});

test('a part of a file is cut from the plain one', async () => {
  const sent = await ask('/assets/page-a1.js', { 'Accept-Encoding': 'br', Range: 'bytes=0-5' });
  expect([sent.status, sent.headers['content-encoding'], sent.body.toString()]).toEqual([206, undefined, 'export']);
});

test('a path that climbs out, and a folder with no build, answer as before', async () => {
  expect((await ask('/assets/../assets/none.js', { 'Accept-Encoding': 'br' })).status).toBe(404);
  const next = jest.fn();
  precompressedAssets(path.join(root, 'nowhere'))({ method: 'GET', path: '/assets/page-a1.js' }, {}, next);
  expect(next).toHaveBeenCalledTimes(1);
});
