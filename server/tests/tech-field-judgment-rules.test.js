'use strict';

const protocols = require('../config/protocols.json');
const migration = require('../models/migrations/20261203033000_tech_field_judgment_kb_articles');
const { technicianKnowledgeRow } = require('../services/knowledge/technician-categories');

const ML_AMOUNT_RE = /\d\s*(?:ml|milliliters?|millilitres?|cc)\b/i;
const TECH_PRICE_LEAK_RE = /\$\s*\d|\bbest price\s*:/i;
const TECH_BANNED_SAFETY_RE = /\b(?:safe(?:ly)?\s+(?:for|around)\s+(?:kids|pets|children|family)|pet-safe|kid-safe|epa-approved|epa approved|non-?toxic|chemical-?free)\b/i;
const FIXED_DRY_MIN_RE = /\b\d+\s*(?:-\s*\d+\s*)?(?:min|mins|minutes?)\b[^\n.]*(?:dry|re-?enter)/i;
const PLACEHOLDER_TECH_RE = /\bTech [23]\b|all 3 techs|\(all 3\)/;

function buildMockKnex(initialRows = []) {
  const rows = initialRows.map((r) => ({ ...r }));
  const deletedEmbeddings = [];
  let nextId = 1;

  function makeQuery(table) {
    const filters = [];
    const qb = {
      where(a, b) {
        if (typeof a === 'function') {
          const orPreds = [];
          const sub = {
            where(k, v) { orPreds.push((r) => r[k] === v); return sub; },
            orWhere(k, v) { orPreds.push((r) => r[k] === v); return sub; },
          };
          a.call(sub, sub);
          filters.push((r) => orPreds.some((p) => p(r)));
        } else if (typeof a === 'object') {
          Object.entries(a).forEach(([k, v]) => filters.push((r) => r[k] === v));
        } else {
          filters.push((r) => r[a] === b);
        }
        return qb;
      },
      orderBy() { return qb; },
      forUpdate() { return qb; },
      first() {
        const match = rows.find((r) => filters.every((f) => f(r)));
        return Promise.resolve(match || null);
      },
      insert(rec) {
        const created = { id: `kb-${nextId++}`, ...rec };
        rows.push(created);
        return {
          returning: () => Promise.resolve([created]),
        };
      },
      del() {
        if (table === 'knowledge_embeddings') {
          deletedEmbeddings.push(filters.length);
          return Promise.resolve(1);
        }
        let removed = 0;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (filters.every((f) => f(rows[i]))) {
            rows.splice(i, 1);
            removed += 1;
          }
        }
        return Promise.resolve(removed);
      },
      then(resolve, reject) {
        return Promise.resolve(rows.filter((r) => filters.every((f) => f(r)))).then(resolve, reject);
      },
    };
    return qb;
  }

  const trx = (table) => makeQuery(table);
  trx.isTransaction = true;
  trx.schema = {
    hasTable: async (t) => t === 'knowledge_base' || t === 'knowledge_embeddings',
  };
  trx.transaction = async (fn) => fn(trx);
  return { trx, rows, deletedEmbeddings };
}

describe('Tech field judgment rules — KB seed migration & protocols.json', () => {
  test('all 3 KB articles pass tech visibility, copy compliance, and stale-facts Check H invariants', () => {
    expect(migration._ARTICLES).toHaveLength(3);
    expect(migration._AUDIT_ACTION.length).toBeLessThanOrEqual(96);
    expect(migration._AUDIT_ACTION_DOWN.length).toBeLessThanOrEqual(96);

    for (const article of migration._ARTICLES) {
      expect(article.category).toBe('protocols');
      expect(article.path).toMatch(/^protocols\/[a-z0-9-]+\.md$/);
      expect(article.slug).toMatch(/^[a-z0-9-]+$/);

      const fullText = [article.title, article.summary, article.content].join('\n');
      expect(fullText).not.toMatch(ML_AMOUNT_RE);
      expect(fullText).not.toMatch(TECH_PRICE_LEAK_RE);
      expect(fullText).not.toMatch(TECH_BANNED_SAFETY_RE);
      expect(fullText).not.toMatch(FIXED_DRY_MIN_RE);
      expect(fullText).not.toMatch(PLACEHOLDER_TECH_RE);
      expect(fullText).not.toMatch(/Waves Pest Control & Lawn Care|Waves Lawn & Pest/i);

      const projected = technicianKnowledgeRow({
        ...article,
        visible_to_techs: true,
        status: 'active',
        active: true,
      });
      expect(projected).not.toBeNull();
      expect(projected.content).toBe(article.content);
    }
  });

  test('migration up() inserts idempotently and down() removes only migration-seeded rows', async () => {
    const customExisting = {
      id: 'kb-human',
      path: migration._ARTICLES[0].path,
      slug: migration._ARTICLES[0].slug,
      title: 'Human Edited Pest Rules',
      content: 'Custom human content',
      metadata: JSON.stringify({ custom: true }),
    };
    const { trx, rows } = buildMockKnex([customExisting]);

    await migration.up(trx);
    expect(rows).toHaveLength(3);
    // Pre-existing article is preserved untouched.
    expect(rows.find((r) => r.id === 'kb-human').content).toBe('Custom human content');
    const seeded = rows.filter((r) => r.id !== 'kb-human');
    expect(seeded).toHaveLength(2);
    for (const r of seeded) {
      expect(r.visible_to_techs).toBe(true);
      expect(r.status).toBe('active');
      expect(r.active).toBe(true);
      expect(JSON.parse(r.metadata).seededByMigration).toBe(migration._MIGRATION);
    }

    // Second up() is a no-op.
    await migration.up(trx);
    expect(rows).toHaveLength(3);

    // down() removes only the 2 migration-seeded rows and preserves the human row.
    await migration.down(trx);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('kb-human');
  });

  test('protocols.json carries recurring pest, termite, and mosquito field judgment rules', () => {
    const pestNotes = protocols.pest.notes.join('\n');
    expect(pestNotes).toMatch(/FlowZone/i);
    expect(pestNotes).toMatch(/B&G/i);
    expect(pestNotes).toMatch(/4 applications per home per calendar year/i);
    expect(pestNotes).toMatch(/locked gate/i);
    expect(pestNotes).toMatch(/bee removal and relocation specialist/i);

    const termiteNotes = protocols.termite.notes.join('\n');
    expect(termiteNotes).toMatch(/FDACS-13645/);
    expect(termiteNotes).toMatch(/never free for WaveGuard members/i);
    expect(termiteNotes).toMatch(/never verbally promise/i);
    expect(termiteNotes).toMatch(/Trelona ATBS/);

    const mosquitoNotes = protocols.mosquito.notes.join('\n');
    expect(mosquitoNotes).toMatch(/never claim disease prevention/i);
    expect(mosquitoNotes).toMatch(/9x seasonal/i);
    expect(mosquitoNotes).toMatch(/misting system's app/i);
  });
});
