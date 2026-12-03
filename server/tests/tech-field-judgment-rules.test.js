'use strict';

const protocols = require('../config/protocols.json');
const migration = require('../models/migrations/20261203033000_tech_field_judgment_kb_articles');
const preserveMigration = require('../models/migrations/20261203033500_tech_field_judgment_kb_preserve_edits');
const alignMigration = require('../models/migrations/20261203034000_tech_field_judgment_pest_rule_alignment');
const { extractProtocolSnippet } = require('../services/intelligence-bar/tech-tools');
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
      update(patch) {
        let updated = 0;
        for (const r of rows) {
          if (filters.every((f) => f(r))) {
            Object.assign(r, patch);
            updated += 1;
          }
        }
        return Promise.resolve(updated);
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

  test('preserve-edits migration protects admin-edited seeded rows across full rollback and is idempotent', async () => {
    expect(preserveMigration._AUDIT_ACTION.length).toBeLessThanOrEqual(96);
    expect(preserveMigration._TARGETS).toHaveLength(3);

    const customExisting = {
      id: 'kb-human',
      path: migration._ARTICLES[0].path,
      slug: migration._ARTICLES[0].slug,
      title: 'Human Edited Pest Rules',
      content: 'Pre-existing human article',
      metadata: JSON.stringify({ custom: true }),
    };
    const { trx, rows } = buildMockKnex([customExisting]);

    await migration.up(trx);
    await preserveMigration.up(trx);
    // Second run is a no-op.
    await preserveMigration.up(trx);

    expect(rows).toHaveLength(3);
    expect(JSON.parse(rows.find((r) => r.id === 'kb-human').metadata)).toEqual({ custom: true });
    for (const r of rows.filter((row) => row.id !== 'kb-human')) {
      const meta = JSON.parse(r.metadata);
      expect(meta.seededByMigration).toBeUndefined();
      expect(meta.originalSeedMigration).toBe(migration._MIGRATION);
      expect(meta.rollbackProtectedBy).toBe(preserveMigration._MIGRATION);
    }

    // Simulate admin edit via PUT /api/admin/knowledge/article/:id (preserves metadata).
    const edited = rows.find((r) => r.slug === migration._ARTICLES[1].slug);
    edited.content = 'Updated termite SOP by admin';

    // Roll back both migrations in reverse order: all 3 rows and admin edits survive.
    await preserveMigration.down(trx);
    await migration.down(trx);
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.slug === migration._ARTICLES[1].slug).content).toBe('Updated termite SOP by admin');
    expect(rows.find((r) => r.id === 'kb-human').content).toBe('Pre-existing human article');
  });

  test('extractProtocolSnippet surfaces late-section field rules within the 2,500-char limit', () => {
    const pestArticle = migration._ARTICLES.find((a) => a.slug === 'pest-cockroach-field-judgment-rules').content;
    const termiteArticle = migration._ARTICLES.find((a) => a.slug === 'termite-wdo-field-judgment-rules').content;
    const mosquitoArticle = migration._ARTICLES.find((a) => a.slug === 'mosquito-field-judgment-rules').content;

    const mistingSnippet = extractProtocolSnippet(mosquitoArticle, 'misting exposure drift staining');
    expect(Array.from(mistingSnippet).length).toBeLessThanOrEqual(2500);
    expect(mistingSnippet).toMatch(/pause the entire system immediately/i);
    expect(mistingSnippet).toMatch(/Neighbor drift complaint/i);
    expect(mistingSnippet).toMatch(/Siding or vehicle staining/i);

    const roachSnippet = extractProtocolSnippet(pestArticle, 'german cockroach two visits');
    expect(Array.from(roachSnippet).length).toBeLessThanOrEqual(2500);
    expect(roachSnippet).toMatch(/Tekko Pro IGR on Visit 1 only/i);

    const beeSnippet = extractProtocolSnippet(pestArticle, 'honey bee wall colony');
    expect(Array.from(beeSnippet).length).toBeLessThanOrEqual(2500);
    expect(beeSnippet).toMatch(/bee removal and relocation specialist/i);

    const preslabSnippet = extractProtocolSnippet(termiteArticle, 'pre-slab FDACS');
    expect(Array.from(preslabSnippet).length).toBeLessThanOrEqual(2500);
    expect(preslabSnippet).toMatch(/FL s\. 482\.0815/);

    expect(extractProtocolSnippet('Short protocol guidance', 'anything')).toBe('Short protocol guidance');
  });

  test('alignment migration updates pest KB rules idempotently, preserves copy compliance, and leaves human edits intact', async () => {
    expect(alignMigration._AUDIT_ACTION.length).toBeLessThanOrEqual(96);

    const { trx, rows } = buildMockKnex([]);
    await migration.up(trx);
    await preserveMigration.up(trx);
    await alignMigration.up(trx);

    const pestRow = rows.find((r) => r.slug === alignMigration._SLUG);
    expect(pestRow.content).toMatch(/after one 0\.06% treatment/);
    expect(pestRow.content).toMatch(/Bee & Wasp Control Protocol/);
    expect(pestRow.content).toMatch(/FDACS-registered beekeeper/);
    expect(pestRow.content).not.toMatch(/bee removal and relocation specialist/i);
    expect(pestRow.content).not.toMatch(ML_AMOUNT_RE);
    expect(pestRow.content).not.toMatch(TECH_PRICE_LEAK_RE);
    expect(pestRow.content).not.toMatch(TECH_BANNED_SAFETY_RE);
    expect(pestRow.content).not.toMatch(FIXED_DRY_MIN_RE);
    expect(pestRow.content).not.toMatch(PLACEHOLDER_TECH_RE);

    const beeSnippet = extractProtocolSnippet(pestRow.content, 'honey bee wall colony');
    expect(Array.from(beeSnippet).length).toBeLessThanOrEqual(2500);
    expect(beeSnippet).toMatch(/FDACS-registered beekeeper/);
    expect(beeSnippet).toMatch(/48 h\+ comb removal/);

    // Second up() and down() are no-ops.
    const snapshot = pestRow.content;
    await alignMigration.up(trx);
    await alignMigration.down(trx);
    expect(pestRow.content).toBe(snapshot);

    // Pre-existing human-edited row without old lines stays untouched.
    const human = buildMockKnex([{ id: 'kb-h', slug: alignMigration._SLUG, content: 'Custom SOP' }]);
    await alignMigration.up(human.trx);
    expect(human.rows[0].content).toBe('Custom SOP');
  });

  test('protocols.json carries recurring pest, termite, and mosquito field judgment rules', () => {
    const pestNotes = protocols.pest.notes.join('\n');
    expect(pestNotes).toMatch(/FlowZone/i);
    expect(pestNotes).toMatch(/B&G/i);
    expect(pestNotes).toMatch(/after one 0\.06% treatment/i);
    expect(pestNotes).toMatch(/locked gate/i);
    expect(pestNotes).toMatch(/FDACS-registered beekeeper/i);
    expect(pestNotes).toMatch(/Bee & Wasp/i);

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
