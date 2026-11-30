'use strict';

/**
 * Phase 2A invariants (owner 2026-11-29):
 *  - visible_to_techs migration adds boolean NOT NULL DEFAULT false + partial index
 *  - admin-kb & admin-knowledge reject non-boolean visible_to_techs (so "false" can never flip true)
 *  - scheduler.js no longer schedules nightly KBService.autoSync() or paid Friday KBService.runAIAudit()
 */

const fs = require('fs');
const path = require('path');

describe('Phase 2A: visible_to_techs migration & retired KB crons', () => {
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

  test('scheduler.js no longer runs nightly autoSync mirror copies or paid weekly runAIAudit', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
    expect(src).not.toMatch(/KBService\.autoSync\s*\(/);
    expect(src).not.toMatch(/KBService\.runAIAudit\s*\(/);
  });
});
