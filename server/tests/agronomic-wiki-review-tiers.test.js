// Guards the exception-based review-tier system (owner directive 2026-07-06:
// "exception-based review, not manual approval of everything"):
//  - classifier maps confidence + compliance signals + contradictions to
//    green/yellow/red with auditable flags
//  - generatePage stamps tier/status; red → pending_review; approval is
//    sticky while the risk reasons are unchanged; a human block holds; a
//    manual tier pin survives regeneration
//  - reviewPage / setTierOverride / getReviewQueue service methods
//  - trusted filters: searchWiki({trustedOnly}) and the estimate/knowledge
//    consumers only read auto/approved pages

jest.mock('../models/db', () => {
  const fn = (table) => global.__tierDbMock(table);
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/models', () => ({ DEEP: 'test-model', ROUTINE: 'test-model', FLAGSHIP: 'test-model' }));
jest.mock('../services/lawn-grass-context', () => ({
  loadCustomerGrassContext: jest.fn(async () => ({})),
  irrigationTypeHasSystem: jest.fn(() => null),
}));
jest.mock('@anthropic-ai/sdk', () => {
  return class MockAnthropic {
    constructor() {
      this.messages = { create: (...args) => global.__anthropicCreate(...args) };
    }
  };
});

const wiki = require('../services/agronomic-wiki');
const { classifyReviewTier, sameFlagSets } = wiki.__private;

function makeDb(responses = {}) {
  const state = { responses, calls: {}, inserts: {}, updates: {}, deletes: {} };
  const dbFn = (table) => {
    const rec = { table, ops: [] };
    (state.calls[table] = state.calls[table] || []).push(rec);
    const callIdx = state.calls[table].length - 1;
    const resolveRows = () => {
      const conf = state.responses[table];
      if (typeof conf === 'function') return conf(rec, callIdx) || [];
      if (Array.isArray(conf)) return conf;
      return [];
    };
    const b = {};
    for (const m of ['where', 'andWhere', 'orWhere', 'whereRaw', 'orWhereRaw', 'whereIn', 'whereNotIn', 'orderBy', 'orderByRaw', 'limit', 'offset', 'select', 'groupBy']) {
      b[m] = (...args) => {
        rec.ops.push([m, args]);
        if (typeof args[0] === 'function') args[0].call(b);
        return b;
      };
    }
    b.first = async (...args) => { rec.ops.push(['first', args]); return resolveRows()[0] ?? null; };
    b.insert = (row) => {
      rec.ops.push(['insert', [row]]);
      (state.inserts[table] = state.inserts[table] || []).push(row);
      return {
        returning: async () => [{ id: `${table}-${(state.inserts[table] || []).length}`, ...row }],
        then: (res, rej) => Promise.resolve([1]).then(res, rej),
      };
    };
    b.update = (patch) => {
      rec.ops.push(['update', [patch]]);
      (state.updates[table] = state.updates[table] || []).push(patch);
      return {
        returning: async () => [{ ...(resolveRows()[0] || {}), ...patch }],
        then: (res, rej) => Promise.resolve(1).then(res, rej),
      };
    };
    b.del = async () => { state.deletes[table] = (state.deletes[table] || 0) + 1; return 1; };
    b.then = (res, rej) => {
      let rows;
      try { rows = resolveRows(); } catch (err) { return Promise.reject(err).then(res, rej); }
      return Promise.resolve(rows).then(res, rej);
    };
    return b;
  };
  dbFn.state = state;
  return dbFn;
}

function useDb(responses) {
  const dbFn = makeDb(responses);
  global.__tierDbMock = dbFn;
  return dbFn.state;
}

const CLEAN_TEXT = '# Page\n\n*Field intelligence from Waves treatment outcomes — not label guidance.*\n\nOutcome prose.';

beforeEach(() => {
  global.__anthropicCreate = jest.fn(async () => ({
    content: [{ text: CLEAN_TEXT }],
    usage: { input_tokens: 10, output_tokens: 20 },
    model: 'test-model',
  }));
});

// ── classifier ─────────────────────────────────────────────────────────────

describe('classifyReviewTier', () => {
  test('low confidence → red with low_confidence flag', () => {
    expect(classifyReviewTier({ confidence: 'low', content: 'plain prose' }))
      .toEqual({ tier: 'red', flags: ['low_confidence'] });
  });

  test('moderate confidence → yellow', () => {
    expect(classifyReviewTier({ confidence: 'moderate', content: 'plain prose' }).tier).toBe('yellow');
  });

  test('high confidence, clean content → green', () => {
    expect(classifyReviewTier({ confidence: 'high', content: 'plain prose' }))
      .toEqual({ tier: 'green', flags: [] });
  });

  test('compliance signals force red at any confidence', () => {
    for (const phrase of ['the June blackout window', 'per county ordinance', 'local ordinances require', 'REI is 12 hours', 'rei is 12 hours', 're-entry interval of 4 hours', 'reentry interval of 4 hours', 'do not apply to bahia', 'do-not-apply on bahia', 'phytotoxicity risk']) {
      const { tier, flags } = classifyReviewTier({ confidence: 'very_high', content: phrase });
      expect(tier).toBe('red');
      expect(flags).toContain('compliance_content');
    }
  });

  test('open contradiction and external source force red', () => {
    expect(classifyReviewTier({ confidence: 'high', content: 'x', hasOpenContradiction: true }).tier).toBe('red');
    expect(classifyReviewTier({ confidence: 'high', content: 'x', externalSource: true }).tier).toBe('red');
  });

  test('sameFlagSets is order-insensitive and parses JSON strings', () => {
    expect(sameFlagSets(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameFlagSets('["a"]', ['a'])).toBe(true);
    expect(sameFlagSets(['a'], ['a', 'b'])).toBe(false);
  });
});

describe('KB-copy trust propagation', () => {
  test('reviewPage block flips the synced KB copy to flagged', async () => {
    const page = { id: 'ke-1', slug: 'product/talstar-p', human_notes: null };
    const state = useDb({ knowledge_entries: [page], knowledge_base: [] });

    await wiki.reviewPage('product/talstar-p', { action: 'block', reviewedBy: 'admin' });

    expect(state.updates.knowledge_base).toEqual([
      expect.objectContaining({ status: 'flagged', active: false }),
    ]);
    const kbCall = state.calls.knowledge_base[0];
    const whereObj = kbCall.ops.find(([m, a]) => m === 'where' && typeof a[0] === 'object')[1][0];
    expect(whereObj).toEqual({ wiki_entry_id: 'ke-1', source: 'wiki-sync' });
  });

  test('reviewPage approve flips the synced KB copy back to active', async () => {
    const page = { id: 'ke-1', slug: 'product/talstar-p', human_notes: null };
    const state = useDb({ knowledge_entries: [page], knowledge_base: [] });

    await wiki.reviewPage('product/talstar-p', { action: 'approve', reviewedBy: 'admin' });

    expect(state.updates.knowledge_base).toEqual([
      expect.objectContaining({ status: 'active', active: true }),
    ]);
  });

});

describe('contradiction gate recompute', () => {
  test('recomputeEntryReviewGate flips a trusted page and its KB mirror on a new contradiction', async () => {
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'green', review_status: 'auto', risk_flags: [],
      }],
      knowledge_contradictions: [{ id: 'kc-1' }],
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    const patch = (state.updates.knowledge_entries || [])[0];
    expect(patch.review_tier).toBe('red');
    expect(patch.review_status).toBe('pending_review');
    expect(JSON.parse(patch.risk_flags)).toEqual(expect.arrayContaining(['open_contradiction', 'contradiction:kc-1']));
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'flagged', active: false }),
    ]));
  });

  test('a SECOND contradiction re-gates a page approved despite the first one', async () => {
    // Approval was granted while kc-1 was open (its identity is in the risk
    // state). kc-2 arriving changes the flag set, so sticky approval must
    // not absorb it.
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'red', review_status: 'approved',
        risk_flags: ['open_contradiction', 'contradiction:kc-1'],
      }],
      knowledge_contradictions: [{ id: 'kc-1' }, { id: 'kc-2' }],
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    const patch = (state.updates.knowledge_entries || [])[0];
    expect(patch.review_status).toBe('pending_review');
    expect(JSON.parse(patch.risk_flags)).toContain('contradiction:kc-2');
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'flagged', active: false }),
    ]));
  });

  test('approval stays sticky while the SAME contradictions are open', async () => {
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'red', review_status: 'approved',
        risk_flags: ['open_contradiction', 'contradiction:kc-1'],
      }],
      knowledge_contradictions: [{ id: 'kc-1' }],
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    expect(state.updates.knowledge_entries).toBeUndefined(); // no state change
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'active', active: true }), // approved = trusted
    ]));
  });

  test('clearing the last contradiction un-gates the page and mirror immediately', async () => {
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'red', review_status: 'pending_review',
        risk_flags: ['open_contradiction', 'contradiction:kc-1'],
      }],
      knowledge_contradictions: [], // resolved/dismissed via the PATCH route
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    const patch = (state.updates.knowledge_entries || [])[0];
    expect(patch.review_tier).toBe('green');
    expect(patch.review_status).toBe('auto');
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'active', active: true }),
    ]));
  });

  test('approval survives a risk SHRINK — resolving one of two reasons keeps it approved', async () => {
    // Approved red page with two risk reasons; the contradiction is resolved,
    // low confidence remains. The new flag set is a SUBSET of the approved
    // one — no unapproved risk appeared, so the approval holds and the
    // mirror stays trusted.
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'low',
        review_tier: 'red', review_status: 'approved',
        risk_flags: ['low_confidence', 'open_contradiction', 'contradiction:kc-1'],
      }],
      knowledge_contradictions: [],
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    const patch = (state.updates.knowledge_entries || [])[0];
    expect(patch.review_status).toBe('approved'); // flags shrank → still approved
    expect(JSON.parse(patch.risk_flags)).toEqual(['low_confidence']);
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'active', active: true }),
    ]));
  });

  test('a placeholder stub stays gated through recomputes — clearing its contradiction cannot trust it', async () => {
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/talstar-p',
        content: '# Product: Talstar P\n\n*Pending AI generation — 30 data points available.*',
        confidence: 'high',
        review_tier: 'red', review_status: 'pending_review',
        risk_flags: ['generation_stub', 'open_contradiction', 'contradiction:kc-1'],
      }],
      knowledge_contradictions: [], // last blocker cleared
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    const patch = (state.updates.knowledge_entries || [])[0];
    expect(patch.review_tier).toBe('red');
    expect(patch.review_status).toBe('pending_review');
    expect(JSON.parse(patch.risk_flags)).toContain('generation_stub');
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'flagged', active: false }),
    ]));
  });

  test('a NEW contradiction re-gates a green-pinned page (pins do not outrank live exceptions)', async () => {
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'green', review_status: 'auto',
        risk_flags: ['low_confidence', 'manual_override'],
      }],
      knowledge_contradictions: [{ id: 'kc-1' }],
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    const patch = (state.updates.knowledge_entries || [])[0];
    expect(patch.review_tier).toBe('red');
    expect(patch.review_status).toBe('pending_review');
    const flags = JSON.parse(patch.risk_flags);
    expect(flags).toEqual(expect.arrayContaining(['open_contradiction', 'contradiction:kc-1', 'manual_override']));
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'flagged', active: false }),
    ]));
  });

  test('clearing a pinned page contradiction strips the identity flags but keeps it queued', async () => {
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'red', review_status: 'pending_review',
        risk_flags: ['manual_override', 'open_contradiction', 'contradiction:kc-1'],
      }],
      knowledge_contradictions: [],
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    const patch = (state.updates.knowledge_entries || [])[0];
    expect(JSON.parse(patch.risk_flags)).toEqual(['manual_override']);
    // status stays pending_review — a human closes out the exception
    expect(patch.review_status).toBe('pending_review');
  });

  test('recomputeEntryReviewGate RETHROWS write failures (detector dedup means no retry)', async () => {
    const inner = makeDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'green', review_status: 'auto', risk_flags: [],
      }],
      knowledge_contradictions: [{ id: 'kc-1' }],
      knowledge_base: [],
    });
    global.__tierDbMock = (table) => {
      const b = inner(table);
      if (table === 'knowledge_entries') {
        const origUpdate = b.update;
        b.update = (patch) => ({ then: (res, rej) => Promise.reject(new Error('write failed')).then(res, rej), returning: origUpdate(patch).returning });
      }
      return b;
    };

    await expect(wiki.recomputeEntryReviewGate('ke-1')).rejects.toThrow('write failed');
  });

  test('recomputeEntryReviewGate is a no-op without an entry id', async () => {
    const state = useDb({ knowledge_entries: [] });
    await wiki.recomputeEntryReviewGate(null);
    expect(state.updates.knowledge_entries).toBeUndefined();
  });

  test('assumeOpenIds gates a FIRST contradiction even when the lookup fails', async () => {
    // The detector just inserted kc-9 against a trusted page that has no
    // stored contradiction flags. The live lookup fails — the caller-known
    // id must still close the gate.
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'green', review_status: 'auto', risk_flags: [],
      }],
      knowledge_contradictions: () => { throw new Error('relation unavailable'); },
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1', { assumeOpenIds: ['kc-9'] });

    const patch = (state.updates.knowledge_entries || [])[0];
    expect(patch.review_status).toBe('pending_review');
    expect(JSON.parse(patch.risk_flags)).toEqual(expect.arrayContaining(['open_contradiction', 'contradiction:kc-9']));
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'flagged', active: false }),
    ]));
  });

  test('a FAILED contradiction lookup preserves the existing gate (fail closed)', async () => {
    // The live query throws; the stored contradiction:kc-1 identity must be
    // treated as still open — the page stays gated and the mirror flagged,
    // instead of being silently trusted on lookup failure.
    const state = useDb({
      knowledge_entries: [{
        id: 'ke-1', slug: 'product/prodiamine',
        content: '# Product\n\nClean prose.', confidence: 'high',
        review_tier: 'red', review_status: 'pending_review',
        risk_flags: ['open_contradiction', 'contradiction:kc-1'],
      }],
      knowledge_contradictions: () => { throw new Error('relation unavailable'); },
      knowledge_base: [],
    });

    await wiki.recomputeEntryReviewGate('ke-1');

    // same reconstructed flag set → no state change, and crucially no
    // downgrade to auto/trusted
    expect(state.updates.knowledge_entries).toBeUndefined();
    expect(state.updates.knowledge_base).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'flagged', active: false }),
    ]));
  });
});

// ── review service methods ─────────────────────────────────────────────────

describe('review service methods', () => {
  test('reviewPage approve stamps status, reviewer and log', async () => {
    const page = { id: 'ke-1', slug: 'product/talstar-p', human_notes: null };
    const state = useDb({ knowledge_entries: [page] });

    const updated = await wiki.reviewPage('product/talstar-p', { action: 'approve', notes: 'looks right', reviewedBy: 'admin' });

    expect(updated.review_status).toBe('approved');
    const patch = state.updates.knowledge_entries[0];
    expect(patch.review_status).toBe('approved');
    expect(patch.last_human_review).toBeInstanceOf(Date);
    expect(patch.reviewed_by).toBe('admin');
    const log = (state.inserts.knowledge_update_log || []).find((r) => r.action === 'review');
    expect(log.trigger_type).toBe('human_review');
  });

  test('reviewPage refuses to approve a generation stub (but can still block it)', async () => {
    const stub = {
      id: 'ke-1', slug: 'product/talstar-p', human_notes: null,
      content: '# Product: Talstar P\n\n*Pending AI generation — 30 data points available.*',
      risk_flags: ['generation_stub'],
    };
    const state = useDb({ knowledge_entries: [stub], knowledge_base: [] });

    await expect(wiki.reviewPage('product/talstar-p', { action: 'approve' }))
      .rejects.toMatchObject({ isOperational: true, statusCode: 409 });
    // nothing written, mirror untouched
    expect(state.updates.knowledge_entries).toBeUndefined();
    expect(state.updates.knowledge_base).toBeUndefined();

    // blocking a stub is still a valid human judgment
    const blocked = await wiki.reviewPage('product/talstar-p', { action: 'block' });
    expect(blocked.review_status).toBe('blocked');
  });

  test('setTierOverride refuses green/yellow pins while contradictions are open', async () => {
    const page = {
      id: 'ke-1', slug: 'product/prodiamine', content: '# Real content',
      review_tier: 'red', review_status: 'pending_review',
      risk_flags: ['open_contradiction', 'contradiction:kc-1'],
    };
    const state = useDb({
      knowledge_entries: [page],
      knowledge_contradictions: [{ id: 'kc-1' }],
      knowledge_base: [],
    });

    await expect(wiki.setTierOverride('product/prodiamine', 'green'))
      .rejects.toMatchObject({ isOperational: true, statusCode: 409 });
    expect(state.updates.knowledge_entries).toBeUndefined();

    // red pin (keep gated) is still allowed with open contradictions
    const pinned = await wiki.setTierOverride('product/prodiamine', 'red');
    expect(pinned.review_status).toBe('pending_review');
  });

  test('setTierOverride refuses green/yellow pins on a generation stub (red pin allowed)', async () => {
    const stub = {
      id: 'ke-1', slug: 'product/talstar-p',
      content: '# Product: Talstar P\n\n*Pending AI generation — 30 data points available.*',
      risk_flags: ['generation_stub'],
    };
    const state = useDb({ knowledge_entries: [stub], knowledge_base: [] });

    await expect(wiki.setTierOverride('product/talstar-p', 'green'))
      .rejects.toMatchObject({ isOperational: true, statusCode: 409 });
    expect(state.updates.knowledge_entries).toBeUndefined();
    expect(state.updates.knowledge_base).toBeUndefined();

    // pinning red keeps it gated — valid
    const pinned = await wiki.setTierOverride('product/talstar-p', 'red');
    expect(pinned.review_status).toBe('pending_review');
  });

  test('a failed GATING mirror update propagates instead of reading as success', async () => {
    const page = { id: 'ke-1', slug: 'product/talstar-p', human_notes: null, content: '# Real content', risk_flags: [] };
    const inner = makeDb({ knowledge_entries: [page] });
    global.__tierDbMock = (table) => {
      const b = inner(table);
      if (table === 'knowledge_base') {
        b.update = () => ({ then: (res, rej) => Promise.reject(new Error('update failed')).then(res, rej) });
      }
      return b;
    };

    // block = un-trusting the mirror; a persistent failure (initial +
    // retry) must surface
    await expect(wiki.reviewPage('product/talstar-p', { action: 'block' }))
      .rejects.toThrow('update failed');
    // approve = re-trusting; a failure is conservative (mirror stays
    // flagged) and must NOT abort the approval
    const approved = await wiki.reviewPage('product/talstar-p', { action: 'approve' });
    expect(approved.review_status).toBe('approved');
  });

  test('a GATING mirror update that fails once succeeds via the immediate retry', async () => {
    const page = { id: 'ke-1', slug: 'product/talstar-p', human_notes: null, content: '# Real content', risk_flags: [] };
    const inner = makeDb({ knowledge_entries: [page], knowledge_base: [] });
    let kbUpdateCalls = 0;
    global.__tierDbMock = (table) => {
      const b = inner(table);
      if (table === 'knowledge_base') {
        const origUpdate = b.update;
        b.update = (patch) => {
          kbUpdateCalls += 1;
          if (kbUpdateCalls === 1) {
            return { then: (res, rej) => Promise.reject(new Error('transient')).then(res, rej) };
          }
          return origUpdate(patch);
        };
      }
      return b;
    };

    const blocked = await wiki.reviewPage('product/talstar-p', { action: 'block' });
    expect(blocked.review_status).toBe('blocked');
    expect(kbUpdateCalls).toBe(2); // initial failure + successful retry
  });

  test('reviewPage rejects unknown actions and missing pages', async () => {
    useDb({ knowledge_entries: [] });
    await expect(wiki.reviewPage('x', { action: 'promote' })).rejects.toThrow(/Unsupported review action/);
    expect(await wiki.reviewPage('missing', { action: 'approve' })).toBeNull();
  });

  test('setTierOverride pins the tier and adds manual_override', async () => {
    const page = { id: 'ke-1', slug: 'product/talstar-p', risk_flags: ['low_confidence'] };
    const state = useDb({ knowledge_entries: [page] });

    await wiki.setTierOverride('product/talstar-p', 'green', { reviewedBy: 'admin' });

    const patch = state.updates.knowledge_entries[0];
    expect(patch.review_tier).toBe('green');
    expect(patch.review_status).toBe('auto');
    expect(JSON.parse(patch.risk_flags)).toEqual(expect.arrayContaining(['low_confidence', 'manual_override']));
  });

  test('getReviewQueue buckets pending, blocked and recent yellow', async () => {
    const state = useDb({
      knowledge_entries: (rec, idx) => {
        if (idx === 0) return [{ id: 'p1', review_status: 'pending_review' }];
        if (idx === 1) return [{ id: 'b1', review_status: 'blocked' }];
        return [{ id: 'y1', review_tier: 'yellow' }];
      },
    });

    const queue = await wiki.getReviewQueue();

    expect(queue.pending).toHaveLength(1);
    expect(queue.blocked).toHaveLength(1);
    expect(queue.recentYellow).toHaveLength(1);
    expect(state.calls.knowledge_entries).toHaveLength(3);
  });
});

// ── trusted read filters ───────────────────────────────────────────────────

describe('trusted read filters', () => {
  test('searchWiki filters to trusted statuses only when asked', async () => {
    const state = useDb({ knowledge_entries: [] });

    await wiki.searchWiki('large patch', { trustedOnly: true });
    await wiki.searchWiki('large patch');

    const [trusted, open] = state.calls.knowledge_entries;
    expect(trusted.ops.find(([m, a]) => m === 'whereIn' && a[0] === 'review_status')[1][1]).toEqual(['auto', 'approved']);
    expect(open.ops.find(([m, a]) => m === 'whereIn' && a[0] === 'review_status')).toBeUndefined();
  });

  test('TRUSTED_STATUSES is exported for consumers', () => {
    expect(wiki.TRUSTED_STATUSES).toEqual(['auto', 'approved']);
  });
});
