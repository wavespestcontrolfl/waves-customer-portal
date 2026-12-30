/**
 * Tests never reach the internet. Any connection to another machine is refused at once.
 *
 * Some suites loaded a route that reads the live weather service in the background. A slow answer held the test up, or
 * came after the suite had ended: Jest then reports code loaded "after the Jest environment has been torn down" and the
 * job fails with every test green.
 */
const net = require('node:net');

const GUARD = Symbol.for('waves.tests.noInternet');
const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::']);
// The test databases someone set: DATABASE_URL, or a suite's own, such as PORTAL_CHAT_TEST_DATABASE_URL.
for (const [name, value] of Object.entries(process.env)) {
  if (/(?:DATABASE|DB)_URL$/.test(name) && URL.canParse(value)) LOCAL.add(new URL(value).hostname);
}

// connect() takes (options), (port, host), (path), or Node's own already sorted [options, callback].
function hostOf(args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (first !== null && typeof first === 'object') return first.path ? null : first.host;
  return typeof second === 'string' ? second : null;
}

if (!net.Socket.prototype[GUARD]) {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connectLocalOnly(...args) {
    const host = hostOf(args);
    if (!host || LOCAL.has(host)) return connect.apply(this, args);
    const refused = Object.assign(new Error(`tests do not reach the internet (${host})`), { code: 'ENETUNREACH' });
    process.nextTick(() => this.destroy(refused));
    return this;
  };
  Object.defineProperty(net.Socket.prototype, GUARD, { value: true });
}
