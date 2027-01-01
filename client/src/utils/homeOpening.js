// Opens the customer Home screen with one request instead of 20 (docs/speed-rules.md rule 1).
//
// GET /home-open sends each home read's answer as one line, as soon as it is ready. The cards still ask for their own
// read through api.request: the first ask for each gets the line that came (or is coming), and every later ask goes to
// the server as before. A missing, old or refused (401) line, or an opening that fails, gives null: the ordinary
// request then runs, with its own sign-in renewal and errors.
const MAX_AGE_MS = 15000;
// One silent connection must not hold up every card: after this long with nothing new, each card asks for itself.
const SILENT_MS = 5000;

// The same list as server/routes/home-open.js (homeOpening.test.js compares them).
export const homeReads = (customerId) => [
  '/auth/me', '/auth/properties?scope=saved',
  '/schedule/next', '/tracking/today', '/services?limit=1&propertyScoped=1',
  '/billing/balance', '/billing/autopay',
  '/requests', `/lawn-health/${customerId}`, '/property-score', '/property-alerts',
  '/customer-notifications/unread-count', '/portal-messages/unread-count', '/photo-id',
  '/misting-system', '/yard-wrapped', '/property/pet-name-ask', '/satisfaction/review-card',
  '/property-recommendations', '/feed/newsletter', '/feed/blog?limit=6',
];
// Asked only when a visit is on today's tracker, which shows them.
const trackerReads = ['/property/preferences', '/feed/weather'];

// The addresses that open on Home (PortalPage reads the same ?tab=). Any other tab asks for its own data.
export function opensHome({ pathname, search }) {
  const tab = new URLSearchParams(search).get('tab');
  return pathname === '/' && (!tab || tab === 'dashboard' || tab === 'request');
}

export async function readLines(response, onPart, onLine) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    onPart();
    const lines = (rest + decoder.decode(part.value, { stream: true })).split('\n');
    rest = lines.pop();
    lines.forEach((line) => onLine(JSON.parse(line)));
  }
}

// `send` resolves to the streamed response. `isCurrent` says whether the login that opened this is still the one in use.
export function startHomeOpening({ customerId, send, isCurrent }) {
  const reads = new Map([...homeReads(customerId), ...trackerReads].map((path) => {
    let settle;
    const answer = new Promise((resolve) => { settle = resolve; });
    return [path, { answer, settle }];
  }));
  const all = [...reads.values()];
  const stop = new AbortController();
  let timer;
  const wait = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), SILENT_MS); };
  wait();
  void (async () => {
    try {
      const response = await send(stop.signal);
      if (response?.ok) await readLines(response, wait, (line) => reads.get(line.path)?.settle({ ...line, at: Date.now() }));
    } catch { /* the cards ask for themselves */ } finally {
      clearTimeout(timer);
      all.forEach(({ settle }) => settle(null));
    }
  })();
  return {
    // The answer to one read, once. Null: ask the server.
    async take(path) {
      const read = reads.get(path);
      if (!read || read.taken) return null;
      read.taken = true;
      const line = await read.answer;
      if (!line || line.status === 401 || Date.now() - line.at > MAX_AGE_MS || !isCurrent()) return null;
      return new Response(JSON.stringify(line.body), { status: line.status, headers: { 'Content-Type': 'application/json' } });
    },
  };
}
