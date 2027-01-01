import READS from '../../../shared/opening-reads.json';

// Opens a customer screen (Home, Visits, Billing or Plan) with one request (docs/speed-rules.md rule 1).
//
// GET /home-open sends the answer to each of its reads as one line, as soon as it is ready. The cards still ask for their own
// read through api.request: the first ask for each gets the line that came (or is coming), and every later ask goes to
// the server as before. A missing, old or refused (401) line, or an opening that fails, gives null: the ordinary
// request then runs, with its own sign-in renewal and errors.
const MAX_AGE_MS = 15000;
// One silent connection must not hold up every card: after this long with nothing new, each card asks for itself.
const SILENT_MS = 5000;

// Billing reads Auto Pay for its totals and again for the Auto Pay card, a moment apart: one line answers both.
const READ_TWICE = { billing: '/billing/autopay' };

// Every read the server may send for a screen (server/routes/home-open.js reads the same list).
export const openingReads = (screen, customerId) => [
  ...READS[screen], ...(screen === 'home' ? READS.whenTracked : []), ...(READS.whenWalletOpen[screen] || []),
].map((path) => path.replace(':customerId', customerId));

// The screen an address opens (PortalPage reads the same ?tab=). Null: a tab that asks for its own data.
export function openingScreen({ pathname, search }) {
  const tab = new URLSearchParams(search).get('tab');
  if (pathname !== '/') return null;
  if (!tab || tab === 'dashboard' || tab === 'request') return 'home';
  if (tab === 'schedule') return 'visits';
  return ['visits', 'billing', 'plan'].includes(tab) ? tab : null;
}

async function readLines(response, onPart, onLine) {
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
export function startHomeOpening({ screen = 'home', customerId, send, isCurrent }) {
  const reads = new Map(openingReads(screen, customerId).map((path) => {
    let settle;
    const answer = new Promise((resolve) => { settle = resolve; });
    return [path, { answer, settle, uses: path === READ_TWICE[screen] ? 2 : 1 }];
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
    // The answer to one read, once (READ_TWICE: twice). Null: ask the server.
    async take(path) {
      const read = reads.get(path);
      if (!read?.uses) return null;
      read.uses -= 1;
      const line = await read.answer;
      if (!line || line.status === 401 || Date.now() - line.at > MAX_AGE_MS || !isCurrent()) return null;
      return new Response(JSON.stringify(line.body), { status: line.status, headers: { 'Content-Type': 'application/json' } });
    },
  };
}
