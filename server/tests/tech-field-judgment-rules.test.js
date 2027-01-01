'use strict';

const protocols = require('../config/protocols.json');
const migration = require('../models/migrations/20261203052500_tech_field_judgment_kb_articles');
const { extractProtocolSnippet, searchLiveProtocols } = require('../services/intelligence-bar/tech-tools');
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
      expect(fullText).not.toMatch(/bee removal and relocation specialist/i);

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

  test('migration up() inserts idempotently and non-destructive down() preserves pre-existing and admin-edited rows', async () => {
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
    expect(rows.find((r) => r.id === 'kb-human').content).toBe('Custom human content');

    const seeded = rows.filter((r) => r.id !== 'kb-human');
    expect(seeded).toHaveLength(2);
    for (const r of seeded) {
      expect(r.visible_to_techs).toBe(true);
      expect(r.status).toBe('active');
      expect(r.active).toBe(true);
      expect(JSON.parse(r.metadata).originalSeedMigration).toBe(migration._MIGRATION);
    }

    // Second up() is a no-op.
    await migration.up(trx);
    expect(rows).toHaveLength(3);

    // Simulate admin edit on a seeded article and verify down() preserves all rows.
    const adminEdited = rows.find((r) => r.slug === migration._ARTICLES[1].slug);
    adminEdited.content = 'Updated termite SOP by admin';

    await migration.down(trx);
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.slug === migration._ARTICLES[1].slug).content).toBe('Updated termite SOP by admin');
    expect(rows.find((r) => r.id === 'kb-human').content).toBe('Custom human content');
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
    expect(beeSnippet).toMatch(/FDACS-registered beekeeper/i);
    expect(beeSnippet).toMatch(/customer accepts mandatory 48 h\+ comb removal/i);

    const preslabSnippet = extractProtocolSnippet(termiteArticle, 'pre-slab FDACS');
    expect(Array.from(preslabSnippet).length).toBeLessThanOrEqual(2500);
    expect(preslabSnippet).toMatch(/FL s\. 482\.0815/);

    const callbackSnippet = extractProtocolSnippet(mosquitoArticle, 'mosquito callback crosscheck 7 days');
    expect(Array.from(callbackSnippet).length).toBeLessThanOrEqual(2500);
    expect(callbackSnippet).toMatch(/before day 21/i);
    expect(callbackSnippet).toMatch(/ONLY when adult mosquitoes are resting/i);
    expect(callbackSnippet).toMatch(/7 days/i);

    const antSnippet = extractProtocolSnippet(pestArticle, 'ant trails taurus trelona');
    expect(Array.from(antSnippet).length).toBeLessThanOrEqual(2500);
    expect(antSnippet).toMatch(/Trelona termite bait stations/i);
    expect(antSnippet).toMatch(/interior crack-and-crevice only/i);
    expect(antSnippet).toMatch(/Keep gel bait off sprayed surfaces/i);
    expect(antSnippet).toMatch(/never spray any liquid .* over gel bait/i);

    const vehicleSnippet = extractProtocolSnippet(pestArticle, 'vehicle german roach add-on');
    expect(Array.from(vehicleSnippet).length).toBeLessThanOrEqual(2500);
    expect(vehicleSnippet).toMatch(/Vehicle Roach Add-On/i);

    const nestSnippet = extractProtocolSnippet(pestArticle, 'sweep inactive wasp nests live');
    expect(Array.from(nestSnippet).length).toBeLessThanOrEqual(2500);
    expect(nestSnippet).toMatch(/inactive wasp nests/i);
    expect(nestSnippet).toMatch(/Bee & Wasp Control Protocol/i);
    expect(nestSnippet).toMatch(/Taurus SC yearly eligibility counter/i);
    expect(nestSnippet).toMatch(/NEVER spray Crosscheck over or around bait stations/i);

    const mistingPauseSnippet = extractProtocolSnippet(mosquitoArticle, 'misting app cold-weather pause 50 F');
    expect(Array.from(mistingPauseSnippet).length).toBeLessThanOrEqual(2500);
    expect(mistingPauseSnippet).toMatch(/verify the installed controller's cold-weather pause setting/i);
    expect(mistingPauseSnippet).toMatch(/pause manually when automatic protection is unavailable/i);

    const interiorSnippet = extractProtocolSnippet(pestArticle, 'inside customer home kitchens bathrooms');
    expect(Array.from(interiorSnippet).length).toBeLessThanOrEqual(2500);
    expect(interiorSnippet).toMatch(/Inspect kitchens, bathrooms/i);
    expect(interiorSnippet).toMatch(/targeted interior crack-and-crevice/i);

    expect(extractProtocolSnippet('Short protocol guidance', 'anything')).toBe('Short protocol guidance');
  });

  test('protocols.json carries recurring pest, termite, and mosquito field judgment rules', () => {
    const pestNotes = protocols.pest.notes.join('\n');
    expect(pestNotes).toMatch(/FlowZone/i);
    expect(pestNotes).toMatch(/inactive nests only/i);
    expect(pestNotes).toMatch(/B&G/i);
    expect(pestNotes).toMatch(/0\.06% .*2 applications per calendar year/i);
    expect(pestNotes).toMatch(/Trelona termite bait stations/i);
    expect(pestNotes).toMatch(/targeted non-routine baiting only/i);
    expect(pestNotes).toMatch(/locked gate/i);
    expect(pestNotes).toMatch(/Bee & Wasp/i);
    expect(pestNotes).toMatch(/FDACS-registered beekeeper/i);
    expect(protocols.pest.visits[0].secondary).toMatch(/targeted non-routine bed baiting only/i);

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

  test('searchLiveProtocols preserves visit instructions within 2,500 chars on real pest, termite, and mosquito cards', () => {
    const pestHits = searchLiveProtocols('pest', { forTech: true, technician: true });
    const pestCard = pestHits.find((h) => h.title === 'Pest Control Protocol');
    expect(pestCard).toBeDefined();
    expect(Array.from(pestCard.snippet).length).toBeLessThanOrEqual(2500);
    expect(pestCard.snippet).toMatch(/Visit 1 \(Any\):/);
    expect(pestCard.snippet).toMatch(/Treated exterior perimeter band/);
    expect(pestCard.snippet).toMatch(/Swept eaves, window frames, door frames, and lanai/);
    expect(pestCard.snippet).not.toMatch(TECH_PRICE_LEAK_RE);
    expect(pestCard.snippet).not.toMatch(ML_AMOUNT_RE);

    const termiteHits = searchLiveProtocols('termite', { forTech: true, technician: true });
    const termiteCard = termiteHits.find((h) => h.title === 'Termite Control Protocol');
    expect(termiteCard).toBeDefined();
    expect(Array.from(termiteCard.snippet).length).toBeLessThanOrEqual(2500);
    expect(termiteCard.snippet).toMatch(/Visit \d+/);
    expect(termiteCard.snippet).not.toMatch(TECH_PRICE_LEAK_RE);

    const mosquitoHits = searchLiveProtocols('mosquito', { forTech: true, technician: true });
    const mosquitoCard = mosquitoHits.find((h) => h.title === 'Mosquito Control Protocol');
    expect(mosquitoCard).toBeDefined();
    expect(Array.from(mosquitoCard.snippet).length).toBeLessThanOrEqual(2500);
    expect(mosquitoCard.snippet).toMatch(/Visit \d+/);
    expect(mosquitoCard.snippet).toMatch(/hold BOTH Adjourn and Tekko Pro until day 21/i);
    expect(mosquitoCard.snippet).toMatch(/ONLY when adults are resting/i);
    expect(mosquitoCard.snippet).toMatch(/December to February only when adults are present/i);
    expect(mosquitoCard.snippet).toMatch(/no repeat inside 7 days/i);
    expect(mosquitoCard.snippet).not.toMatch(TECH_PRICE_LEAK_RE);
  });
});
