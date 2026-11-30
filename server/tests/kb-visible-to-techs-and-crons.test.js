'use strict';

/**
 * Phase 2A + 2B invariants (owner 2026-11-29):
 *  - visible_to_techs migration adds boolean NOT NULL DEFAULT false + partial index
 *  - scheduler.js retires KBService.autoSync, KBService.runAIAudit, weeklyRefreshIfDue,
 *    syncToClaudeopediaIfDue, and sendYellowDigestIfDue, while keeping live
 *    sweepMissingOutcomeWeather and runLawnKnowledgeReconcile
 *  - GATE_LAWN_WIKI_PAUSE and GATE_WIKI_YELLOW_DIGEST are removed
 *  - knowledge-index CONNECTORS excludes retired `wiki` corpus
 */

const fs = require('fs');
const path = require('path');

describe('Phase 2A+2B: visible_to_techs migration, retired crons, and gate cleanup', () => {
  test('migration adds visible_to_techs boolean NOT NULL DEFAULT false and drops cleanly', async () => {
    const migration = require('../models/migrations/20261129233000_kb_visible_to_techs');
    const ops = [];
    const knex = {
      schema: {
        hasTable: jest.fn(async () => true),
        hasColumn: jest.fn(async () => false),
        alterTable: jest.fn(async (table, cb) => {
          const col = {
            notNullable: jest.fn(() => col),
            defaultTo: jest.fn((val) => { ops.push({ table, defaultTo: val }); return col; }),
          };
          cb({
            boolean: jest.fn((name) => { ops.push({ table, addBool: name }); return col; }),
            dropColumn: jest.fn((name) => ops.push({ table, dropCol: name })),
          });
        }),
      },
      raw: jest.fn(async (sql) => ops.push({ raw: sql })),
    };

    await migration.up(knex);
    expect(ops).toContainEqual({ table: 'knowledge_base', addBool: 'visible_to_techs' });
    expect(ops).toContainEqual({ table: 'knowledge_base', defaultTo: false });
    expect(ops.some((o) => o.raw && o.raw.includes('idx_knowledge_base_visible_to_techs'))).toBe(true);

    knex.schema.hasColumn.mockResolvedValueOnce(true);
    await migration.down(knex);
    expect(ops.some((o) => o.raw && o.raw.includes('DROP INDEX IF EXISTS idx_knowledge_base_visible_to_techs'))).toBe(true);
    expect(ops).toContainEqual({ table: 'knowledge_base', dropCol: 'visible_to_techs' });
  });

  test('scheduler.js retires paid AI audit, autoSync mirror, and lawn-wiki AI refresh crons while keeping weather sweep & protocol reconcile', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
    expect(src).not.toMatch(/KBService\.runAIAudit\s*\(/);
    expect(src).not.toMatch(/KBService\.autoSync\s*\(/);
    expect(src).not.toMatch(/weeklyRefreshIfDue\s*\(/);
    expect(src).not.toMatch(/syncToClaudeopediaIfDue\s*\(/);
    expect(src).not.toMatch(/sendYellowDigestIfDue\s*\(/);
    expect(src).toMatch(/sweepMissingOutcomeWeather\s*\(/);
    expect(src).toMatch(/runLawnKnowledgeReconcile\s*\(/);
  });

  test('GATE_LAWN_WIKI_PAUSE and wiki-yellow-digest are deleted and CONNECTORS omits wiki', () => {
    const gatesSrc = fs.readFileSync(path.join(__dirname, '../config/feature-gates.js'), 'utf8');
    expect(gatesSrc).not.toContain('GATE_LAWN_WIKI_PAUSE');
    expect(gatesSrc).not.toContain('lawnWikiPauseLive');
    expect(fs.existsSync(path.join(__dirname, '../services/wiki-yellow-digest.js'))).toBe(false);

    const { CONNECTORS, RETIRED_SOURCES } = require('../services/knowledge-index/connectors');
    expect(CONNECTORS.map((c) => c.source)).not.toContain('wiki');
    expect(RETIRED_SOURCES).toContain('wiki');
  });

  test('syncKnowledgeIndex purges retired wiki chunks and supports skipEmbeds for $0 FTS-only refresh', async () => {
    const ingestSrc = fs.readFileSync(path.join(__dirname, '../services/knowledge-index/ingest.js'), 'utf8');
    expect(ingestSrc).toMatch(/whereIn\('source', RETIRED_SOURCES\)\.del\(\)/);
    expect(ingestSrc).toMatch(/skipEmbeds\s*=\s*false/);

    const schedulerSrc = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
    expect(schedulerSrc).toMatch(/syncKnowledgeIndex\(\{\s*skipEmbeds:\s*!hybridOn\s*\}\)/);
  });
});
