jest.mock('../models/db');
jest.mock('../services/seo/omega-indexer');
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => true) }));

const knexPg = require('knex')({ client: 'pg' });
const db = require('../models/db');
const omega = require('../services/seo/omega-indexer');
const { isEnabled } = require('../config/feature-gates');
const { pushForIndexing, markLive, _test } = require('../services/seo/link-prospect-verifier');

// Mock the knex builder. claimOmegaUrl runs inside db.transaction and performs:
//   1. trx.raw('SELECT pg_advisory_xact_lock(...)', ['omega_index', urlKey])
//   2. first('id') probe for any row already holding omega_submitted_url
//   3. first('id') probe for any active sibling already indexed
//   4. first('id') probe for any row holding an unexpired omega_inflight claim
//   5. conditional update setting omega_inflight + omega_inflight_url (returns `claimAffected`)
let claimAffected;
let updates; // every update { wheres, whereRaws, patch }
let rawCalls; // every trx.raw / db.raw call
let probeResults; // { alreadySubmitted, alreadyIndexed, inflightOther }

function wireDb(probes = {}) {
  claimAffected = 1;
  updates = [];
  rawCalls = [];
  probeResults = {
    alreadySubmitted: null,
    alreadyIndexed: null,
    inflightOther: null,
    ...probes,
  };
  db.raw = jest.fn((sql, bindings) => {
    rawCalls.push({ sql, bindings });
    return { __raw: sql, bindings };
  });
  db.transaction = jest.fn(async (cb) => cb(db));
  db.mockImplementation(() => {
    const state = { wheres: [], whereNots: [], whereIns: [], whereRaws: [] };
    const b = {};
    b.where = jest.fn((...args) => {
      if (typeof args[0] === 'function') args[0](b);
      else state.wheres.push(args);
      return b;
    });
    b.orWhere = jest.fn((...args) => { state.wheres.push(['or', ...args]); return b; });
    b.whereNot = jest.fn((...args) => { state.whereNots.push(args); return b; });
    b.whereRaw = jest.fn((sql, bindings) => { state.whereRaws.push({ sql, bindings }); return b; });
    b.whereIn = jest.fn((col, vals) => { state.whereIns.push({ col, vals }); return b; });
    for (const m of ['whereNull', 'whereNotNull', 'forUpdate']) b[m] = jest.fn(() => b);
    b.select = jest.fn(() => Promise.resolve([]));
    b.first = jest.fn(() => {
      const sqlAll = state.whereRaws.map((w) => w.sql).join(' ');
      if (sqlAll.includes("omega_submitted_url")) return Promise.resolve(probeResults.alreadySubmitted);
      if (sqlAll.includes("omega_inflight")) return Promise.resolve(probeResults.inflightOther);
      return Promise.resolve(probeResults.alreadyIndexed);
    });
    b.update = jest.fn((patch) => {
      updates.push({ ...state, patch });
      const qs = patch.quality_signals;
      if (qs && qs.__raw && qs.__raw.includes("'{omega_inflight}'")) return Promise.resolve(claimAffected);
      return Promise.resolve(1);
    });
    return b;
  });
}

const rawOf = (u) => (u && u.patch && u.patch.quality_signals && u.patch.quality_signals.__raw) || '';
const claimUpdate = () => updates.find((u) => rawOf(u).includes("'{omega_inflight}'"));
const successWrites = () => updates.filter((u) => rawOf(u).includes("'{omega_submitted_url}'"));
const successWrite = () => successWrites()[0]?.patch;
const siblingMirrorWrite = () => updates.find((u) => rawOf(u).includes('to_jsonb(live_url::text)'));
const failureWrite = () => updates.find((u) => rawOf(u).includes("'{omega_attempts}'"))?.patch;
const releaseWrite = () => updates.find((u) => rawOf(u) === "quality_signals - 'omega_inflight' - 'omega_inflight_url'")?.patch;
const advisoryLockCall = () => rawCalls.find((c) => c.sql.includes('pg_advisory_xact_lock'));

const NOW = new Date('2026-06-12T08:00:00Z');
const URL = 'https://showmysites.com/x/';
const base = { id: 'p1', status: 'placed', indexing_status: 'not_checked', target_domain: 'showmysites.com', quality_signals: null };

beforeEach(() => { jest.clearAllMocks(); isEnabled.mockReturnValue(true); });

const push = (p, url, dofollow, opts = { dofollowConfirmed: true }) => pushForIndexing(p, url, dofollow, NOW, opts);

// Evaluates the Postgres scalar expression produced by canonicalLinkUrlSql /
// omegaUrlKeySql (COALESCE, btrim, split_part, regexp_replace, lower, substr,
// length, ||, +) directly so tests verify resulting normalized values, not just
// SQL compilation.
function evalPgUrlSql(expr, colName, colValue) {
  let pos = 0;
  const skipWs = () => { while (pos < expr.length && /\s/.test(expr[pos])) pos += 1; };
  const peek = () => { skipWs(); return expr[pos]; };
  const consume = (tok) => {
    skipWs();
    if (!expr.startsWith(tok, pos)) throw new Error(`Expected "${tok}" at ${pos} in ${expr}`);
    pos += tok.length;
  };
  const parseString = (escaped) => {
    consume("'");
    let out = '';
    while (pos < expr.length) {
      const ch = expr[pos++];
      if (ch === "'" && expr[pos] === "'") { out += "'"; pos += 1; continue; }
      if (ch === "'") return out;
      if (escaped && ch === '\\') {
        const nx = expr[pos++];
        const map = { t: '\t', n: '\n', r: '\r', f: '\f', v: '\v', '\\': '\\', "'": "'" };
        out += Object.prototype.hasOwnProperty.call(map, nx) ? map[nx] : nx;
      } else {
        out += ch;
      }
    }
    throw new Error(`Unterminated SQL string in ${expr}`);
  };
  const parseExpr = () => {
    let left = parseAdd();
    while (true) {
      skipWs();
      if (!expr.startsWith('||', pos)) break;
      pos += 2;
      const right = parseAdd();
      left = (left == null || right == null) ? null : `${left}${right}`;
    }
    return left;
  };
  const parseAdd = () => {
    let left = parseAtom();
    while (true) {
      skipWs();
      if (expr[pos] !== '+') break;
      pos += 1;
      const right = parseAtom();
      left = (left == null || right == null) ? null : Number(left) + Number(right);
    }
    return left;
  };
  const parseArgs = () => {
    consume('(');
    const args = [];
    if (peek() !== ')') {
      args.push(parseExpr());
      while (peek() === ',') { consume(','); args.push(parseExpr()); }
    }
    consume(')');
    return args;
  };
  const evalFn = (name, args) => {
    const fn = name.toLowerCase();
    if (fn === 'coalesce') return args.find((a) => a != null) ?? null;
    if (args.some((a) => a == null)) return null;
    if (fn === 'lower') return String(args[0]).toLowerCase();
    if (fn === 'length') return String(args[0]).length;
    if (fn === 'substr') return String(args[0]).slice(Math.max(0, Number(args[1]) - 1));
    if (fn === 'split_part') return String(args[0]).split(String(args[1]))[Number(args[2]) - 1] ?? '';
    if (fn === 'btrim') {
      const chars = new Set(String(args[1] ?? ' ').split(''));
      const s = String(args[0]);
      let a = 0; let b = s.length;
      while (a < b && chars.has(s[a])) a += 1;
      while (b > a && chars.has(s[b - 1])) b -= 1;
      return s.slice(a, b);
    }
    if (fn === 'regexp_replace') {
      const [src, pat, repl, flags = ''] = args;
      const jsFlags = `${flags.includes('g') ? 'g' : ''}${flags.includes('i') ? 'i' : ''}`;
      return String(src).replace(new RegExp(String(pat), jsFlags), String(repl));
    }
    throw new Error(`Unsupported SQL function "${name}"`);
  };
  const parseAtom = () => {
    skipWs();
    if (expr[pos] === '(') { consume('('); const v = parseExpr(); consume(')'); return v; }
    if ((expr[pos] === 'E' || expr[pos] === 'e') && expr[pos + 1] === "'") { pos += 1; return parseString(true); }
    if (expr[pos] === "'") return parseString(false);
    if (/[0-9]/.test(expr[pos])) {
      const m = expr.slice(pos).match(/^[0-9]+/);
      pos += m[0].length;
      return Number(m[0]);
    }
    const m = expr.slice(pos).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (!m) throw new Error(`Unexpected token at ${pos} in ${expr}`);
    pos += m[0].length;
    if (peek() === '(') return evalFn(m[0], parseArgs());
    if (m[0] === colName) return colValue;
    throw new Error(`Unexpected identifier "${m[0]}" in ${expr}`);
  };
  const result = parseExpr();
  skipWs();
  if (pos !== expr.length) throw new Error(`Trailing SQL tokens at ${pos} in ${expr}`);
  return result;
}

describe('omegaUrlKey — canonical JS & SQL URL identity', () => {
  test('normalizes scheme, www, host case, trailing slashes, and fragments while keeping path case', () => {
    expect(_test.omegaUrlKey('https://www.PestsUp.com/3680/Waves-Pest-Control/#contact'))
      .toBe('pestsup.com/3680/Waves-Pest-Control');
    expect(_test.omegaUrlKey('http://pestsup.com/3680/Waves-Pest-Control'))
      .toBe('pestsup.com/3680/Waves-Pest-Control');
    expect(_test.omegaUrlKey('  https://ShowMySites.com/x/  ')).toBe('showmysites.com/x');
    expect(_test.omegaUrlKey('https://example.com/Post')).not.toBe(_test.omegaUrlKey('https://example.com/post'));
    expect(_test.omegaUrlKey('   ')).toBe('');
  });

  test('omegaUrlKeySql and canonicalLinkUrlSql match JS values across edge cases and compile cleanly', () => {
    const omegaSql = _test.omegaUrlKeySql('raw_url');
    const canonSql = _test.canonicalLinkUrlSql('raw_url');
    expect(omegaSql).not.toContain('?');
    expect(canonSql).not.toContain('?');

    const cases = [
      'https://www.PestsUp.com/3680/Waves-Pest-Control/#contact',
      'http://pestsup.com/3680/Waves-Pest-Control',
      'https://example.com/listing?id=1&amp;page=2',
      'https://example.com/listing?id=1&AMP;page=2&amp;sort=asc/#top',
      '//WWW.Example.com/Listing?id=1&amp;page=2/',
      '  https://ShowMySites.com/x/ #frag  ',
      '\t https://Example.com/CasePath/ \n',
      'https://http://example.com/nested',
      'https://Example.com///',
      'https://Example.com?a=1&amp;b=2',
      '   ',
      null,
    ];
    for (const input of cases) {
      expect(evalPgUrlSql(omegaSql, 'raw_url', input)).toBe(_test.omegaUrlKey(input));
      expect(evalPgUrlSql(canonSql, 'raw_url', input)).toBe(_test.canonicalLinkUrl(input));
    }

    const sqlFrag = _test.omegaUrlKeySql("quality_signals->>'omega_submitted_url'");
    expect(sqlFrag).not.toContain('?');
    let compiled;
    expect(() => {
      compiled = knexPg('seo_link_prospects')
        .whereRaw(`${sqlFrag} = ?`, ['pestsup.com/3680/waves-pest-control'])
        .toSQL();
    }).not.toThrow();
    expect(compiled.bindings).toEqual(['pestsup.com/3680/waves-pest-control']);
  });
});

describe('pushForIndexing — Omega dedupe, cross-row guard, atomic claim, retry discipline', () => {
  test('does nothing when seoIntelligence is gated off (no claim, no paid call)', async () => {
    wireDb();
    isEnabled.mockReturnValue(false);
    const out = await push(base, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  test('takes advisory lock, claims, submits dofollow link, records receipt, and mirrors active siblings', async () => {
    wireDb();
    omega.submit.mockResolvedValue({ ok: true, status: 200 });
    const out = await push(base, URL, true);
    expect(out).toBe(true);
    expect(advisoryLockCall()).toEqual({
      sql: 'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))',
      bindings: ['omega_index', 'showmysites.com/x'],
    });
    expect(claimUpdate()).toBeTruthy();
    expect(claimUpdate().patch.quality_signals.bindings).toEqual([NOW.toISOString(), URL]);
    expect(omega.submit).toHaveBeenCalledWith('showmysites.com', [URL]);
    const w = successWrite();
    expect(w).toBeTruthy();
    expect(w.quality_signals.bindings).toContain(URL);
    expect(w.quality_signals.__raw).toMatch(/- 'omega_attempts'/);
    expect(w.quality_signals.__raw).toMatch(/- 'omega_inflight'/);
    expect(w.quality_signals.__raw).toMatch(/- 'omega_inflight_url'/);
    // Active sibling rows sharing the canonical URL get stamped with their own live_url
    const mirror = siblingMirrorWrite();
    expect(mirror).toBeTruthy();
    expect(mirror.whereNots).toEqual([[{ id: 'p1' }]]);
    expect(mirror.whereIns).toEqual([{ col: 'status', vals: ['placed', 'live', 'indexed'] }]);
    expect(failureWrite()).toBeUndefined();
  });

  test('does NOT submit a nofollow link (and never claims)', async () => {
    wireDb();
    const out = await push(base, URL, false);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  test('does NOT submit an already-indexed page', async () => {
    wireDb();
    const indexed = { ...base, status: 'indexed', indexing_status: 'indexed' };
    const out = await push(indexed, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
  });

  test('sibling row already submitted same canonical URL → skips Omega and backfills receipt on current row', async () => {
    wireDb({ alreadySubmitted: { id: 'sibling-row-2' } });
    omega.submit.mockResolvedValue({ ok: true });
    const out = await push(base, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
    expect(claimUpdate()).toBeUndefined();
    const backfill = successWrite();
    expect(backfill).toBeTruthy();
    expect(backfill.quality_signals.bindings).toContain(URL);
  });

  test('active sibling row is already indexed for same canonical URL → skips Omega (no credit spent)', async () => {
    wireDb({ alreadyIndexed: { id: 'sibling-indexed-3' } });
    omega.submit.mockResolvedValue({ ok: true });
    const out = await push(base, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
    expect(claimUpdate()).toBeUndefined();
  });

  test('another row already holds an unexpired in-flight claim for same canonical URL → skips Omega', async () => {
    wireDb({ inflightOther: { id: 'sibling-inflight-4' } });
    omega.submit.mockResolvedValue({ ok: true });
    const out = await push(base, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
    expect(claimUpdate()).toBeUndefined();
  });

  test('lost the atomic claim race → does not call Omega', async () => {
    wireDb();
    claimAffected = 0;
    omega.submit.mockResolvedValue({ ok: true });
    const out = await push(base, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
  });

  test('a failed submit does NOT record omega_submitted_url — it stays retryable', async () => {
    wireDb();
    omega.submit.mockResolvedValue({ ok: false, error: 'boom' });
    const out = await push(base, URL, true);
    expect(out).toBe(false);
    expect(successWrite()).toBeUndefined();
    const w = failureWrite();
    expect(w).toBeTruthy();
    expect(w.quality_signals.bindings).toEqual([1, URL, 'boom']);
    expect(w.quality_signals.__raw).toMatch(/- 'omega_inflight'/);
    expect(w.quality_signals.__raw).toMatch(/- 'omega_inflight_url'/);
  });

  test('the SAME already-submitted URL (including scheme/www/slash/fragment variants) is never re-pushed', async () => {
    wireDb();
    const p = { ...base, quality_signals: { omega_submitted_url: 'http://www.ShowMySites.com/x#top' } };
    const out = await push(p, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(advisoryLockCall()).toBeUndefined();
  });

  test('a MOVED URL is submitted even though the old URL was indexed (URL-scoped dedupe)', async () => {
    wireDb();
    omega.submit.mockResolvedValue({ ok: true });
    const p = { ...base, quality_signals: { omega_submitted_url: 'https://showmysites.com/OLD/' } };
    const movedUrl = 'https://showmysites.com/NEW/';
    const out = await push(p, movedUrl, true);
    expect(out).toBe(true);
    expect(omega.submit).toHaveBeenCalledWith('showmysites.com', [movedUrl]);
    expect(successWrite().quality_signals.bindings).toContain(movedUrl);
  });

  test('attempt cap is per canonical URL: a moved URL resets the budget', async () => {
    wireDb();
    omega.submit.mockResolvedValue({ ok: true });
    const p = { ...base, quality_signals: { omega_attempts: 5, omega_attempt_url: 'https://showmysites.com/OLD/' } };
    const out = await push(p, 'https://showmysites.com/NEW/', true);
    expect(out).toBe(true);
    expect(omega.submit).toHaveBeenCalled();
  });

  test('stops retrying after the cap for the SAME canonical URL (no claim, no call)', async () => {
    wireDb();
    const p = { ...base, quality_signals: { omega_attempts: 5, omega_attempt_url: 'http://www.showmysites.com/x' } };
    const out = await push(p, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
  });

  test('skipped (no API key) releases the claim and burns no attempt', async () => {
    wireDb();
    omega.submit.mockResolvedValue({ ok: false, skipped: true, error: 'OMEGA_INDEXER_API_KEY not set' });
    const out = await push(base, URL, true);
    expect(out).toBe(false);
    expect(omega.submit).toHaveBeenCalledTimes(1);
    expect(successWrite()).toBeUndefined();
    expect(failureWrite()).toBeUndefined();
    expect(releaseWrite()).toBeTruthy();
  });

  test('unexpected error during crawl releases the in-flight claim before rethrowing', async () => {
    wireDb();
    const crawlFn = jest.fn().mockRejectedValue(new Error('socket hang up'));
    await expect(pushForIndexing(base, URL, true, NOW, { crawlFn })).rejects.toThrow('socket hang up');
    expect(omega.submit).not.toHaveBeenCalled();
    expect(releaseWrite()).toBeTruthy();
  });
});

describe('pushForIndexing — crawl-confirms dofollow before spending (unreliable DataForSEO signal)', () => {
  test('DataForSEO says dofollow but a crawl finds nofollow → releases claim, persists is_dofollow=false', async () => {
    wireDb();
    const crawlFn = jest.fn().mockResolvedValue({ found: true, isDofollow: false });
    const out = await pushForIndexing(base, URL, true, NOW, { crawlFn });
    expect(out).toBe(false);
    expect(crawlFn).toHaveBeenCalledWith(URL, base.target_page);
    expect(omega.submit).not.toHaveBeenCalled();
    expect(successWrite()).toBeUndefined();
    expect(releaseWrite()).toBeTruthy();
    expect(releaseWrite().is_dofollow).toBe(false);
  });

  test('crawl cannot reach the page → releases claim, does NOT assert nofollow (retryable)', async () => {
    wireDb();
    const crawlFn = jest.fn().mockResolvedValue({ found: false });
    const out = await pushForIndexing(base, URL, true, NOW, { crawlFn });
    expect(out).toBe(false);
    expect(omega.submit).not.toHaveBeenCalled();
    expect(releaseWrite()).toBeTruthy();
    expect(releaseWrite().is_dofollow).toBeUndefined();
  });

  test('crawl confirms dofollow → submits and records the URL', async () => {
    wireDb();
    omega.submit.mockResolvedValue({ ok: true });
    const crawlFn = jest.fn().mockResolvedValue({ found: true, isDofollow: true });
    const out = await pushForIndexing(base, URL, true, NOW, { crawlFn });
    expect(out).toBe(true);
    expect(crawlFn).toHaveBeenCalled();
    expect(omega.submit).toHaveBeenCalledWith('showmysites.com', [URL]);
    expect(successWrite().quality_signals.bindings).toContain(URL);
  });

  test('dofollowConfirmed=true (crawl path) skips the confirm crawl', async () => {
    wireDb();
    omega.submit.mockResolvedValue({ ok: true });
    const crawlFn = jest.fn();
    const out = await pushForIndexing(base, URL, true, NOW, { dofollowConfirmed: true, crawlFn });
    expect(out).toBe(true);
    expect(crawlFn).not.toHaveBeenCalled();
    expect(omega.submit).toHaveBeenCalled();
  });
});

describe('markLive — a moved/discovered URL resets index state (P2)', () => {
  test('discovered new URL on an already-indexed prospect resets to live/not_checked', async () => {
    wireDb();
    isEnabled.mockReturnValue(false);
    const p = { id: 'p9', status: 'indexed', indexing_status: 'indexed', live_url: 'https://dir.com/OLD/', target_domain: 'dir.com', quality_signals: null };
    await markLive(p, { isDofollow: true, anchorText: 'x', backlinkId: 'b1', discoveredUrl: 'https://dir.com/NEW/' }, NOW);
    expect(updates).toHaveLength(1);
    const patch = updates[0].patch;
    expect(patch.live_url).toBe('https://dir.com/NEW/');
    expect(patch.status).toBe('live');
    expect(patch.indexing_status).toBe('not_checked');
  });

  test('same-URL re-confirm of an indexed row does NOT reset its index state', async () => {
    wireDb();
    isEnabled.mockReturnValue(false);
    const p = { id: 'p9', status: 'indexed', indexing_status: 'indexed', live_url: 'https://dir.com/x/', target_domain: 'dir.com', quality_signals: null };
    await markLive(p, { isDofollow: true, anchorText: 'x', backlinkId: 'b1' }, NOW);
    const patch = updates[0].patch;
    expect(patch.status).toBeUndefined();
    expect(patch.indexing_status).toBeUndefined();
  });
});
