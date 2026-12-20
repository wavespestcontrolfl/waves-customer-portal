const fs = require('fs');
const path = require('path');
const express = require('express');
const { keepErrorReason } = require('../middleware/keep-error-reason');

describe('keepErrorReason: Cloudflare replaces the body of a 502 or 504, so staff answers leave as 503', () => {
  let server;
  let base;

  beforeAll(async () => {
    const app = express();
    app.use(['/api/admin', '/api/tech'], keepErrorReason);
    app.get('/api/:area/status/:code', (req, res) => res.status(Number(req.params.code)).json({ error: 'Google refused the reply.', code: 'google_failed' }));
    app.get('/api/admin/raw', (req, res) => { res.writeHead(504, { 'content-type': 'text/plain' }); res.end('Storage did not answer.'); });
    app.get('/api/admin/thrown', (req, res, next) => next(Object.assign(new Error('Facebook did not answer.'), { statusCode: 502 })));
    app.use((err, req, res, next) => res.status(err.statusCode).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/api`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  test.each([['admin', 502], ['admin', 504], ['tech', 502]])('%s %i keeps its reason and code', async (area, code) => {
    const res = await fetch(`${base}/${area}/status/${code}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Google refused the reply.', code: 'google_failed' });
  });

  test('a raw answer and a thrown error leave the same way', async () => {
    const raw = await fetch(`${base}/admin/raw`);
    expect([raw.status, raw.headers.get('content-type'), await raw.text()]).toEqual([503, 'text/plain', 'Storage did not answer.']);
    const thrown = await fetch(`${base}/admin/thrown`);
    expect([thrown.status, (await thrown.json()).error]).toEqual([503, 'Facebook did not answer.']);
  });

  test.each([200, 409, 500, 503])('a staff %i is not touched', async (code) => {
    expect((await fetch(`${base}/admin/status/${code}`)).status).toBe(code);
  });

  test('a route outside the staff areas keeps its 502', async () => {
    expect((await fetch(`${base}/public/status/502`)).status).toBe(502);
  });

  test('the server installs it ahead of every staff route', () => {
    const [aheadOfStaffRoutes] = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8').split(/app\.use\('\/api\/(?:admin|tech|ai)/);
    expect(aheadOfStaffRoutes).toContain("app.use(['/api/admin', '/api/tech', '/api/ai/admin'], require('./middleware/keep-error-reason').keepErrorReason);");
  });
});
