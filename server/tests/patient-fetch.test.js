// patientFetch against real sockets on this machine. The slow host drops connection requests until its queue frees up.
const http = require('http');
const https = require('https');
const net = require('net');
const { spawn } = require('child_process');
const { patientFetch } = require('../utils/patient-fetch');

const twoAddresses = (_host, _options, done) => done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]);

// The same request over plain http to a local port: patientFetch's own options, no certificate.
function answerFrom(port) {
  return jest.spyOn(https, 'get').mockImplementation((_url, options, done) => http.get(`http://localhost:${port}/`, { ...options, lookup: twoAddresses, agent: false }, done));
}

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return server;
}

afterEach(() => jest.restoreAllMocks());

const SLOW_HOST = `
import socket, time
s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(0)
held = []
for _ in range(3):
    c = socket.socket(); c.setblocking(False)
    try: c.connect(s.getsockname())
    except BlockingIOError: pass
    held.append(c)
print(s.getsockname()[1], flush=True)
time.sleep(0.8)
while True:
    conn, _ = s.accept()
    conn.settimeout(0.3)
    try: asked = conn.recv(4096)
    except OSError: asked = b''
    if asked: conn.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 11\\r\\nConnection: close\\r\\n\\r\\n{"rain": 1}')
    conn.close()
`;

// Only Linux drops a request to a full queue the way a silent host does.
const onLinux = process.platform === 'linux' ? test : test.skip;
onLinux('a host that misses the first connection request is reached on the resend; Node on its own gives up', async () => {
  const slow = spawn('python3', ['-c', SLOW_HOST]);
  try {
    const port = Number(await new Promise((resolve) => { slow.stdout.once('data', resolve); }));
    answerFrom(port);
    const nodeAlone = new Promise((resolve) => {
      net.connect({ host: 'localhost', port, lookup: twoAddresses, autoSelectFamily: true }).on('connect', () => resolve('connected')).on('error', (err) => resolve(err.code));
    });
    const patient = patientFetch('https://iem.test/');
    expect(await nodeAlone).toBe('ETIMEDOUT');
    const res = await patient;
    expect([res.ok, res.status, await res.json()]).toEqual([true, 200, { rain: 1 }]);
  } finally {
    slow.kill();
  }
}, 15000);

test('a refusal is an answer, and a dropped connection reads like the one from fetch()', async () => {
  const server = await serve((_req, res) => { res.statusCode = 429; res.end('Too many requests'); });
  const { port } = server.address();
  answerFrom(port);
  const res = await patientFetch('https://iem.test/');
  expect([res.ok, res.status, await res.text()]).toEqual([false, 429, 'Too many requests']);
  await new Promise((resolve) => { server.close(resolve); });
  await expect(patientFetch('https://iem.test/')).rejects.toMatchObject({ name: 'TypeError', message: 'fetch failed', cause: expect.anything() });
});

test('the caller can end it while the reply is still coming', async () => {
  const server = await serve((_req, res) => { res.write('half'); });
  answerFrom(server.address().port);
  const caller = new AbortController();
  const pending = patientFetch('https://iem.test/', { signal: caller.signal });
  setTimeout(() => caller.abort(), 100);
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  server.closeAllConnections();
  server.close();
});
