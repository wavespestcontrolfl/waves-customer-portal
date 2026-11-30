// GATE_LAWN_V13 and the persisted direct `protocol` knowledge-index corpus:
// the `protocol` corpus must follow the gate both ways within one 15-minute
// reconcile tick, with zero mirror writes into `knowledge_base` (mirrors
// retired 2026-11-29). Synthetic in-memory tables: no database.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const protocolsJson = require('../config/protocols.json');
const v13 = require('../config/lawn-protocol-v13.json');
const KB = require('../services/knowledge-base');
const { syncCorpus } = require('../services/knowledge-index/ingest');
const { CONNECTORS } = require('../services/knowledge-index/connectors');

// The v13 program has no bahia track (owner 2026-10-06): its protocol set is these three.
const V13_TRACKS = Object.keys(v13);
// The corpus marker of the v13 program names its track set, so a track change marks a corpus stale.
const V13_MARKER = `v13:${[...V13_TRACKS].sort().join(',')}+reclaimed`;

function withGate(value, fn) {
  const saved = process.env.GATE_LAWN_V13;
  if (value === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = value;
  return Promise.resolve(fn()).finally(() => {
    if (saved === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = saved;
  });
}

// Minimal table-backed knex for knowledge_embeddings and system_settings.
function makeDb(tables) {
  let id = 0;
  db.fn = { now: () => 'now' };
  db.raw = (sql, args) => ({ raw: sql, args });
  db.mockImplementation((table) => {
    const rows = tables[table] || (tables[table] = []);
    const conds = [];
    const match = (row) => conds.every((c) => c(row));
    const b = {
      where(arg, val) {
        if (typeof arg === 'function') { const alts = []; const inner = { where: (o) => { alts.push(o); return inner; }, orWhere: (o) => { alts.push(o); return inner; } }; arg.call(inner); conds.push((r) => alts.some((o) => Object.entries(o).every(([k, v]) => r[k] === v))); return b; }
        const o = typeof arg === 'string' ? { [arg]: val } : arg;
        conds.push((r) => Object.entries(o).every(([k, v]) => r[k] === v));
        return b;
      },
      whereNot(o) { conds.push((r) => Object.entries(o).every(([k, v]) => r[k] !== v)); return b; },
      whereIn(col, vals) { conds.push((r) => vals.includes(r[col])); return b; },
      whereRaw() { return b; },
      orWhere(o) { const prev = conds.splice(0); conds.push((r) => prev.every((c) => c(r)) || Object.entries(o).every(([k, v]) => r[k] === v)); return b; },
      select() { return Promise.resolve(rows.filter(match)); },
      first() { return Promise.resolve(rows.find(match)); },
      update(p) { return Promise.resolve(rows.filter(match).map((r) => Object.assign(r, p)).length); },
      del() { const keep = rows.filter((r) => !match(r)); const n = rows.length - keep.length; tables[table] = keep; return Promise.resolve(n); },
      insert(r) { const made = { id: `${table}-${++id}`, ...r }; rows.push(made); return Promise.resolve([made]); },
    };
    return b;
  });
}

beforeEach(() => { jest.clearAllMocks(); });

describe('the direct lawn protocol index follows GATE_LAWN_V13 both ways (zero KB mirrors)', () => {
  test('gate on then off: protocol index chunks switch cleanly and never write mirror rows to knowledge_base', async () => {
    const tables = {
      knowledge_base: [],
      knowledge_embeddings: [{ id: 'seed', source: 'protocol', source_id: 'x', chunk_index: 0, content_hash: 'h' }],
    };
    makeDb(tables);

    // Gate on with the index in use and no corpus marker yet: stale, so the first reconcile syncs protocol.
    const first = await withGate('true', () => KB.reconcileLawnProtocolKnowledge());
    expect(first.stale).toBe(true);
    expect(first.index.protocol).toMatchObject({ source: 'protocol' });
    expect(tables.knowledge_base).toHaveLength(0);
    const onText = tables.knowledge_embeddings.filter((r) => r.source_id.startsWith('lawn.')).map((r) => r.content).join('\n');
    expect(onText).toContain('Waves lawn program v13');
    expect(tables.knowledge_embeddings.map((r) => r.source_id)).not.toContain('lawn.bahia');

    // Steady state is a no-op.
    expect((await withGate('true', () => KB.reconcileLawnProtocolKnowledge())).stale).toBe(false);

    // Gate unset: stale now; the reconcile replaces every lawn chunk with the legacy program.
    const second = await withGate(undefined, () => KB.reconcileLawnProtocolKnowledge());
    expect(second.stale).toBe(true);
    expect(second.index.protocol).toMatchObject({ source: 'protocol' });
    expect(tables.knowledge_base).toHaveLength(0);
    const offText = tables.knowledge_embeddings.filter((r) => r.source_id.startsWith('lawn.')).map((r) => r.content).join('\n');
    expect(offText).not.toContain('v13');
    expect(offText).toContain(protocolsJson.lawn.bermuda.visits[0].primary.split('\n')[0]);

    // Back on -> stale -> steady state.
    expect((await withGate('true', () => KB.reconcileLawnProtocolKnowledge())).stale).toBe(true);
    expect((await withGate('true', () => KB.reconcileLawnProtocolKnowledge())).stale).toBe(false);
  });

  test('the index protocol corpus is rebuilt from lawnProtocols() each run: gate off drops the v13 chunks', async () => {
    const tables = { knowledge_embeddings: [] };
    makeDb(tables);
    const connector = CONNECTORS.find((c) => c.source === 'protocol');
    await withGate('true', () => syncCorpus(connector));
    const on = tables.knowledge_embeddings.filter((r) => r.source_id.startsWith('lawn.')).map((r) => r.content).join('\n');
    expect(on).toContain('Waves lawn program v13');
    await withGate(undefined, () => syncCorpus(connector));
    const off = tables.knowledge_embeddings.filter((r) => r.source_id.startsWith('lawn.')).map((r) => r.content).join('\n');
    expect(off).not.toContain('v13');
    expect(off).toContain(protocolsJson.lawn.bermuda.visits[0].primary.split('\n')[0]);
    const ids = tables.knowledge_embeddings.filter((r) => r.source_id.startsWith('lawn.')).map((r) => `${r.source_id}/${r.chunk_index}`);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('protocol corpus failure and upgrade handling', () => {
  const ingest = require('../services/knowledge-index/ingest');
  const seeded = () => ({ knowledge_embeddings: [{ id: 'seed', source: 'protocol', source_id: 'x', chunk_index: 0, content_hash: 'h' }] });
  const marker = (tables, key) => (tables.system_settings || []).find((r) => r.key === key)?.value;

  afterEach(() => jest.restoreAllMocks());

  test('syncCorpus throws once: the next tick retries and finishes; steady state is one settings read', async () => {
    const tables = seeded();
    makeDb(tables);
    const real = ingest.syncCorpus;
    const spy = jest.spyOn(ingest, 'syncCorpus').mockRejectedValueOnce(new Error('index down')).mockImplementation(real);
    await expect(withGate('true', () => KB.reconcileLawnProtocolKnowledge())).rejects.toThrow('index down');
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBeUndefined();
    expect(await withGate('true', () => KB.lawnKnowledgeStale())).toBe(true);

    const retry = await withGate('true', () => KB.reconcileLawnProtocolKnowledge());
    expect(retry.stale).toBe(true);
    expect(Object.keys(retry.index)).toEqual(['protocol']);
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe(V13_MARKER);

    spy.mockClear();
    db.mockClear();
    expect((await withGate('true', () => KB.reconcileLawnProtocolKnowledge())).stale).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(db.mock.calls.map(([table]) => table)).toEqual(['system_settings']);
  });

  test('gate flipped back off with a corpus failure: the legacy marker waits for the successful sync', async () => {
    const tables = seeded();
    makeDb(tables);
    await withGate('true', () => KB.reconcileLawnProtocolKnowledge());
    const real = ingest.syncCorpus;
    jest.spyOn(ingest, 'syncCorpus').mockRejectedValueOnce(new Error('index down')).mockImplementation(real);
    await expect(withGate(undefined, () => KB.reconcileLawnProtocolKnowledge())).rejects.toThrow('index down');
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe(V13_MARKER);
    expect(await withGate(undefined, () => KB.lawnKnowledgeStale())).toBe(true);
    await withGate(undefined, () => KB.reconcileLawnProtocolKnowledge());
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe('legacy');
    expect(await withGate(undefined, () => KB.lawnKnowledgeStale())).toBe(false);
  });

  test('a skipped protocol corpus sync writes no marker, and the next tick retries it', async () => {
    const tables = seeded();
    makeDb(tables);
    const protocolConnector = CONNECTORS.find((c) => c.source === 'protocol');
    jest.spyOn(protocolConnector, 'load').mockRejectedValueOnce(new Error('loader failed'));
    const first = await withGate('true', () => KB.reconcileLawnProtocolKnowledge());
    expect(first.index.protocol).toMatchObject({ source: 'protocol', skipped: true });
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBeUndefined();
    expect(await withGate('true', () => KB.lawnKnowledgeStale())).toBe(true);
    const spy = jest.spyOn(ingest, 'syncCorpus');
    const second = await withGate('true', () => KB.reconcileLawnProtocolKnowledge());
    expect(spy.mock.calls.map(([c]) => c.source)).toEqual(['protocol']);
    expect(second.index.protocol.skipped).toBeUndefined();
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe(V13_MARKER);
  });

  test('the nightly writes the marker too: a gate-off nightly after a v13 reconcile leaves the next gate-on tick stale', async () => {
    const tables = seeded();
    makeDb(tables);
    const protocolConnector = CONNECTORS.find((c) => c.source === 'protocol');
    await withGate('true', () => KB.reconcileLawnProtocolKnowledge());
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe(V13_MARKER);
    await withGate(undefined, () => ingest.syncCorpus(protocolConnector));
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe('legacy');
    expect(await withGate('true', () => KB.lawnKnowledgeStale())).toBe(true);
    const spy = jest.spyOn(ingest, 'syncCorpus');
    await withGate('true', () => KB.reconcileLawnProtocolKnowledge());
    expect(spy.mock.calls.map(([c]) => c.source)).toEqual(['protocol']);
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe(V13_MARKER);
    expect(await withGate('true', () => KB.lawnKnowledgeStale())).toBe(false);
  });

  test('an absent corpus marker is unknown, not legacy: gate off with the index in use is stale once, then settles', async () => {
    const tables = seeded();
    makeDb(tables);
    expect(await withGate(undefined, () => KB.lawnKnowledgeStale())).toBe(true);
    await withGate(undefined, () => KB.reconcileLawnProtocolKnowledge());
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe('legacy');
    expect(await withGate(undefined, () => KB.lawnKnowledgeStale())).toBe(false);
  });

  test('upgrading an already-indexed four-track v13 corpus drops bahia in one tick', async () => {
    const OLD_TRACKS = ['st_augustine', 'bermuda', 'zoysia', 'bahia'];
    const tables = {
      knowledge_embeddings: OLD_TRACKS.map((t, i) => ({
        id: `p-${i}`, source: 'protocol', source_id: `lawn.${t}`, chunk_index: 0, content_hash: 'old',
      })),
      system_settings: [{ key: 'lawn_knowledge.protocol_corpus', value: 'v13' }],
    };
    makeDb(tables);
    expect(await withGate('true', () => KB.lawnKnowledgeStale())).toBe(true);
    const result = await withGate('true', () => KB.reconcileLawnProtocolKnowledge());
    expect(result.stale).toBe(true);
    const indexed = tables.knowledge_embeddings.filter((r) => r.source === 'protocol').map((r) => r.source_id);
    expect(indexed).not.toContain('lawn.bahia');
    expect(indexed).toEqual(expect.arrayContaining(V13_TRACKS.map((t) => `lawn.${t}`)));
    expect(marker(tables, 'lawn_knowledge.protocol_corpus')).toBe(V13_MARKER);
    expect((await withGate('true', () => KB.reconcileLawnProtocolKnowledge())).stale).toBe(false);
  });

  test('the index not in use: no chunks means never stale', async () => {
    const tables = { knowledge_embeddings: [] };
    makeDb(tables);
    expect(await withGate('true', () => KB.lawnKnowledgeStale())).toBe(false);
  });
});
