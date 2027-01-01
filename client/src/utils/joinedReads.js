// The small lists around Schedule, asked for in the same moment, go out as one request (docs/speed-rules.md rule 1).
//
// staffFetch stands in for fetch: each caller gets its own list's answer, as soon as that list is ready, with the status
// and body its own address gives (server/routes/admin-side-lists.js). A list asked for alone goes to its own address. So
// does one with no line, or a refused (401) one: the ordinary request then runs, with its own sign-in renewal and errors.
import { readLines } from './homeOpening';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
// One silent connection must not hold up every list: after this long with nothing new, each asks for itself.
const SILENT_MS = 5000;
// The same list as server/routes/admin-side-lists.js (joinedReads.test.js compares them).
const LISTS = new Set([
  '/tech/truck-day/ready', '/admin/schedule/held-visits', '/admin/schedule/reminders', '/admin/schedule/unassigned',
  '/admin/schedule/on-hold', '/admin/inventory/order-cart', '/admin/inventory/tech-cart', '/tech/follow-ups',
  '/admin/dispatch/alerts', '/admin/schedule/forgotten-money', '/admin/command-center/stale-visits', '/admin/schedule/recurring-alerts',
]);

// A plain read of one of them: nothing of its own (a body, headers, a signal) to carry.
const isSideList = (path, options) => LISTS.has(path.split('?')[0]) && !Object.keys(options).length;

let waiting = []; // { path, init, resolve }

async function sendTogether(asks) {
  const answers = new Map(asks.map((ask) => [ask.path, ask.resolve]));
  const stop = new AbortController();
  let timer;
  const wait = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), SILENT_MS); };
  const query = asks.map(({ path }) => `ask=${encodeURIComponent(path)}`).join('&');
  wait();
  try {
    const response = await fetch(`${API_BASE}/admin/schedule/side-lists?${query}`, { headers: asks[0].init.headers, signal: stop.signal });
    if (response.ok) await readLines(response, wait, (line) => answers.get(line.path)?.(line));
  } catch { /* each list asks for itself */ } finally {
    clearTimeout(timer);
    answers.forEach((resolve) => resolve(null));
  }
}

function sendWaiting() {
  const asks = waiting;
  waiting = [];
  // One request carries one sign-in, and each address once.
  const together = asks.filter((ask, at) => ask.init.headers.Authorization === asks[0].init.headers.Authorization
    && asks.findIndex(({ path }) => path === ask.path) === at);
  const alone = together.length > 1 ? asks.filter((ask) => !together.includes(ask)) : asks;
  alone.forEach(({ resolve }) => resolve(null));
  if (together.length > 1) void sendTogether(together);
}

/** fetch for a staff address: `init` is what is sent, `options` what the caller asked for. */
export async function staffFetch(path, init, options) {
  if (!isSideList(path, options)) return fetch(`${API_BASE}${path}`, init);
  const line = await new Promise((resolve) => {
    if (!waiting.length) setTimeout(sendWaiting);
    waiting.push({ path, init, resolve });
  });
  if (!line || line.status === 401) return fetch(`${API_BASE}${path}`, init);
  return new Response(JSON.stringify(line.body), { status: line.status, headers: { 'Content-Type': 'application/json' } });
}
