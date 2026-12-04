// Sync the two live dispatch wiki articles in `knowledge_base` (and purge stale
// `knowledge_embeddings` chunks) to match the 2026-11-26 staffing-days and
// pest-overflow updates in `wiki/techs/technician-profiles.md` and
// `wiki/protocols/routing-rules.md`.
const fs = require('fs');
const path = require('path');
const knex = require('knex');
const { randomUUID } = require('crypto');

const migration = require('../models/migrations/20261130010000_wiki_dispatch_staffing_days');

const {
  _ARTICLES: ARTICLES,
  _AUDIT_ACTION: AUDIT,
  _AUDIT_ACTION_DOWN: AUDIT_DOWN,
  _applyReplacements: applyReplacements,
} = migration;
const REPO_ROOT = path.join(__dirname, '..', '..');

function readWiki(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function afterContent(article) {
  return [
    `# ${article.path}`,
    '',
    ...article.replacements.flatMap((r) => [r.sectionPrefix, r.next, '']),
  ].join('\n');
}

function beforeContent(article) {
  return [
    `# ${article.path}`,
    '',
    ...article.replacements.flatMap((r) => [r.sectionPrefix, r.old, '']),
  ].join('\n');
}

describe('wiki files and 20261130010000_wiki_dispatch_staffing_days agree (no database)', () => {
  test('audit action names fit audit_log.action varchar(96)', () => {
    expect(AUDIT.length).toBeLessThanOrEqual(96);
    expect(AUDIT_DOWN.length).toBeLessThanOrEqual(96);
  });
  test('both wiki files on disk omit the superseded pre-2026-11-26 lines, and the frozen migration round-trips cleanly via section-scoped line matching', () => {
    for (const article of ARTICLES) {
      const disk = readWiki(article.path);
      for (const r of article.replacements) {
        expect(disk).not.toContain(r.old);
      }
      const prior = beforeContent(article);
      const target = afterContent(article);
      expect(prior).not.toBe(target);
      const up = applyReplacements(prior, article.replacements, 'up', article.path);
      expect(up.content).toBe(target);
      expect(up.changed.map((c) => c.key)).toEqual(article.replacements.map((r) => r.key));
      const down = applyReplacements(up.content, article.replacements, 'down', article.path);
      expect(down.content).toBe(prior);
    }
  });

  test('appending a dispatch exception to an existing line or repeating old wording in another section leaves that text untouched', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const [profiles, routing] = ARTICLES;
      const withException = beforeContent(routing).replace(
        routing.replacements[0].old,
        `${routing.replacements[0].old} (Exception: never on Fridays.)`,
      );
      const resRouting = applyReplacements(withException, routing.replacements, 'up', routing.path);
      expect(resRouting.content).toBe(withException);
      expect(resRouting.changed).toHaveLength(0);

      // Same old line quoted under a different section (e.g. filed-back Q&A) must never be rewritten.
      const quotedInQa = `${afterContent(profiles)}\n\n## Q&A\n${profiles.replacements[0].old}\n`;
      const resQuoted = applyReplacements(quotedInQa, profiles.replacements, 'up', profiles.path);
      expect(resQuoted.content).toBe(quotedInQa);
      expect(resQuoted.changed).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  test('technician-readable routing-rules.md states weekly overflow gating without exposing coworker stop counts or admin-only techs links', () => {
    const routing = readWiki('wiki/protocols/routing-rules.md');
    expect(routing).toContain('weekly target is filled and within Adam\'s remaining weekly capacity');
    expect(routing).not.toContain('wiki/techs/');
    expect(routing).not.toContain('technician-profiles');
    expect(routing).not.toMatch(/\b48\b/);
    expect(routing).not.toMatch(/60\s+total\s+stops|60\s+stops/i);
  });

  test('technician-profiles.md distinguishes Adam total capacity from pest overflow and states the 2026-11-26 schedule', () => {
    const profiles = readWiki('wiki/techs/technician-profiles.md');
    expect(profiles).toContain('Wed–Sun, Mon–Tue off');
    expect(profiles).toContain('4 days a week, Mon–Thu');
    expect(profiles).toContain('~60 total stops/week across all of Adam\'s service lines');
    expect(profiles).toContain('48-stop weekly target');
    expect(profiles).toContain('within his remaining weekly capacity');
  });
});

const SKIP = !process.env.REPAIR_TEST_DATABASE_URL;
jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('20261130010000_wiki_dispatch_staffing_days on PostgreSQL', () => {
  let database;
  const schema = `kb_wiki_staffing_${randomUUID().replaceAll('-', '')}`;
  const tables = ['knowledge_base', 'knowledge_embeddings', 'audit_log'];
  let log;

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.REPAIR_TEST_DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    for (const table of tables) {
      await database.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING DEFAULTS INCLUDING GENERATED)', [schema, table, table]);
    }
  });

  beforeEach(() => { log = jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(async () => {
    log.mockRestore();
    for (const table of tables) await database.raw('TRUNCATE TABLE ??.??', [schema, table]);
  });
  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  const insertArticle = (article, { content = beforeContent(article), slug = article.slug, articlePath = article.path } = {}) =>
    database('knowledge_base').insert({
      id: randomUUID(),
      path: articlePath,
      slug,
      title: article.path,
      category: article.path.includes('/techs/') ? 'operations' : 'protocols',
      content,
      tags: JSON.stringify(['dispatch']),
      confidence: 'high',
      last_verified_at: new Date('2026-11-24T00:00:00Z'),
      verified_by: 'wiki-import',
    }).returning('*').then(([row]) => row);

  const insertChunk = (source, sourceId, content, index = 0) =>
    database('knowledge_embeddings').insert({
      source,
      source_id: sourceId,
      chunk_index: index,
      title: sourceId,
      content,
      content_hash: `${source}-${sourceId}-${index}`,
      embedded_at: new Date(),
    });

  const byPath = (articlePath) => database('knowledge_base').where({ path: articlePath }).first();
  const events = (action = AUDIT) => database('audit_log').where({ action });

  test('updates both articles under FOR UPDATE lock, preserves unrelated Q&A edits, purges matching kb and stale ops_rule chunks, and audits once per article', async () => {
    const qaNote = '\n\n---\n## Q&A (filed 11/25/2026)\n**Q:** Custom staff note?\n\n**A:** Keep this intact.';
    const rows = [];
    for (const article of ARTICLES) {
      rows.push(await insertArticle(article, { content: beforeContent(article) + qaNote }));
      await insertChunk('kb', article.slug, 'old kb chunk', 0);
      await insertChunk('ops_rule', article.opsRuleSourceId, beforeContent(article), 0);
    }
    await insertChunk('kb', 'unrelated-article', 'keep kb chunk', 0);
    await insertChunk('ops_rule', 'protocols/job-scoring.md', 'keep ops chunk', 0);

    await migration.up(database);

    for (const article of ARTICLES) {
      const updated = await byPath(article.path);
      expect(updated.content).toBe(afterContent(article) + qaNote);
      expect(updated.verified_by).toBe('wiki-import');
      expect(new Date(updated.last_verified_at).toISOString()).toBe('2026-11-24T00:00:00.000Z');
      expect(updated.word_count).toBeGreaterThan(0);
      expect(await database('knowledge_embeddings').where({ source: 'kb', source_id: article.slug })).toHaveLength(0);
      expect(await database('knowledge_embeddings').where({ source: 'ops_rule', source_id: article.opsRuleSourceId })).toHaveLength(0);
    }
    expect(await database('knowledge_embeddings').where({ source: 'kb', source_id: 'unrelated-article' })).toHaveLength(1);
    expect(await database('knowledge_embeddings').where({ source: 'ops_rule', source_id: 'protocols/job-scoring.md' })).toHaveLength(1);

    const logged = await events();
    expect(logged).toHaveLength(ARTICLES.length);
    expect(logged.map((e) => e.resource_id).sort()).toEqual(rows.map((r) => String(r.id)).sort());
  });

  test('a second up() run is a no-op and leaves freshly rebuilt embeddings and audit log untouched', async () => {
    for (const article of ARTICLES) await insertArticle(article);
    await migration.up(database);
    for (const article of ARTICLES) {
      await insertChunk('kb', article.slug, afterContent(article), 0);
      await insertChunk('ops_rule', article.opsRuleSourceId, afterContent(article), 0);
    }
    await migration.up(database);
    expect(await events()).toHaveLength(ARTICLES.length);
    for (const article of ARTICLES) {
      expect(await database('knowledge_embeddings').where({ source: 'kb', source_id: article.slug })).toHaveLength(1);
      expect(await database('knowledge_embeddings').where({ source: 'ops_rule', source_id: article.opsRuleSourceId })).toHaveLength(1);
    }
  });

  test('preserves lines with appended dispatch exceptions, keeps their indexed kb chunks intact, and handles missing articles gracefully', async () => {
    const [profiles, routing] = ARTICLES;
    const withException = beforeContent(profiles).replace(
      profiles.replacements[0].old,
      `${profiles.replacements[0].old} (Exception: hold Fridays for commercial bids.)`,
    );
    const routingWithException = beforeContent(routing).replace(
      routing.replacements[0].old,
      `${routing.replacements[0].old} (Exception: hold Fridays.)`,
    );
    await insertArticle(profiles, { content: withException });
    await insertArticle(routing, { content: routingWithException });
    await insertChunk('kb', routing.slug, routingWithException, 0);

    await migration.up(database);

    const updated = await byPath(profiles.path);
    expect(updated.content).toContain('(Exception: hold Fridays for commercial bids.)');
    expect(updated.content).toContain(profiles.replacements[1].next);
    expect(updated.content).toContain(profiles.replacements[2].next);
    expect((await byPath(routing.path)).content).toBe(routingWithException);
    // Routing was untouched and holds the staff-qualified line — its indexed kb chunk must survive.
    expect(await database('knowledge_embeddings').where({ source: 'kb', source_id: routing.slug })).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('line left as it is'));
    expect(await events()).toHaveLength(1);
  });

  test('purges stale kb chunks even when the article already carries the new wording, and down() leaves pre-existing new wording untouched', async () => {
    const [, routing] = ARTICLES;
    await insertArticle(routing, { content: afterContent(routing) });
    await insertChunk('kb', routing.slug, beforeContent(routing), 0);
    await insertChunk('ops_rule', routing.opsRuleSourceId, beforeContent(routing), 0);

    await migration.up(database);

    expect(await events()).toHaveLength(0);
    expect(await database('knowledge_embeddings').where({ source: 'kb', source_id: routing.slug })).toHaveLength(0);
    expect(await database('knowledge_embeddings').where({ source: 'ops_rule', source_id: routing.opsRuleSourceId })).toHaveLength(0);

    // Since up() did not write this row, down() must NOT revert the human-installed new wording.
    await migration.down(database);
    expect((await byPath(routing.path)).content).toBe(afterContent(routing));
    expect(await events(AUDIT_DOWN)).toHaveLength(0);
  });

  test('matches rows by path even with a legacy slug and purges that row\'s actual slug chunks', async () => {
    const [profiles] = ARTICLES;
    await insertArticle(profiles, { slug: 'adam-benetti-technician-profile' });
    await insertChunk('kb', 'adam-benetti-technician-profile', 'legacy slug chunk', 0);

    await migration.up(database);

    expect((await byPath(profiles.path)).content).toBe(afterContent(profiles));
    expect(await database('knowledge_embeddings').where({ source: 'kb', source_id: 'adam-benetti-technician-profile' })).toHaveLength(0);
  });

  test('down() reverses only replacements applied by up(), preserves unrelated edits, purges chunks, audits once, and skips post-up manual edits', async () => {
    const qaNote = '\n\n---\n## Q&A\nKeep me.';
    const [profiles, routing] = ARTICLES;
    // Pre-apply replacement 0 manually on profiles before up() so only replacements 1 & 2 are applied by up().
    const partiallyEdited = beforeContent(profiles).replace(
      profiles.replacements[0].old,
      () => profiles.replacements[0].next,
    );
    await insertArticle(profiles, { content: partiallyEdited + qaNote });
    await insertArticle(routing, { content: beforeContent(routing) + qaNote });

    await migration.up(database);
    for (const article of ARTICLES) {
      await insertChunk('kb', article.slug, afterContent(article), 0);
      await insertChunk('ops_rule', article.opsRuleSourceId, afterContent(article), 0);
    }

    await migration.down(database);

    // On profiles, replacement 0 stays at next (pre-existing before up), while 1 & 2 revert to old.
    expect((await byPath(profiles.path)).content).toBe(partiallyEdited + qaNote);
    expect((await byPath(routing.path)).content).toBe(beforeContent(routing) + qaNote);
    for (const article of ARTICLES) {
      expect(await database('knowledge_embeddings').where({ source: 'kb', source_id: article.slug })).toHaveLength(0);
      expect(await database('knowledge_embeddings').where({ source: 'ops_rule', source_id: article.opsRuleSourceId })).toHaveLength(0);
    }
    expect(await events(AUDIT_DOWN)).toHaveLength(ARTICLES.length);

    // Repeat down() is a no-op.
    await migration.down(database);
    expect(await events(AUDIT_DOWN)).toHaveLength(ARTICLES.length);

    // Post-up manual edit is preserved on down().
    await migration.up(database);
    await database('knowledge_base').where({ path: routing.path }).update({
      content: (await byPath(routing.path)).content.replace(routing.replacements[0].next, '- **Adam:** custom human rule.'),
    });
    await migration.down(database);
    expect((await byPath(routing.path)).content).toContain('- **Adam:** custom human rule.');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('line left as it is'));
  });
});
