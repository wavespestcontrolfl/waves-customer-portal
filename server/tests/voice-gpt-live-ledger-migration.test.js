/**
 * 20261120020000: the GPT-Live spend ledger. It supersedes voice_gpt_live_spend (whose frozen down() drops its table),
 * and its own down() always refuses, so no rollback, named or batch, gives back billed spend or frees the $5 cap.
 */
const migration = require('../models/migrations/20261120020000_voice_gpt_live_ledger');
const modeMigration = require('../models/migrations/20261129040000_voice_gpt_live_ledger_mode');

function fakeKnex({ hasTable = false, hasColumn = false } = {}) {
  const columns = [];
  const indexes = [];
  const t = new Proxy({}, {
    get: (_, kind) => (...args) => {
      if (kind === 'index') {
        indexes.push(args);
        return undefined;
      }
      const [name, ...typeArgs] = args;
      const col = { kind, name, typeArgs, mods: [] };
      columns.push(col);
      const chain = new Proxy({}, { get: (__, mod) => (...modArgs) => { col.mods.push([mod, ...modArgs]); return chain; } });
      return chain;
    },
  });
  const knex = jest.fn();
  knex.fn = { now: () => 'NOW()' };
  knex.schema = {
    hasTable: jest.fn(async () => hasTable),
    hasColumn: jest.fn(async () => hasColumn),
    createTable: jest.fn(async (name, build) => build(t)),
    alterTable: jest.fn(async (name, build) => build(t)),
    dropTableIfExists: jest.fn(async () => {}),
  };
  return { knex, columns, indexes };
}

describe('voice_gpt_live_ledger migration', () => {
  test('up() creates the ledger keyed by call_sid, then drops the superseded table', async () => {
    const { knex, columns } = fakeKnex();
    await migration.up(knex);
    expect(knex.schema.createTable).toHaveBeenCalledWith('voice_gpt_live_ledger', expect.any(Function));
    expect(columns.map((c) => c.name)).toEqual(['call_sid', 'reserved_usd', 'cost_usd', 'created_at', 'admitted_at', 'settled_at']);
    expect(columns[0].mods).toContainEqual(['primary']);
    expect(columns[1].mods).toContainEqual(['notNullable']);
    expect(knex.schema.dropTableIfExists).toHaveBeenCalledWith('voice_gpt_live_spend');
  });

  test('up() keeps an existing ledger', async () => {
    const { knex } = fakeKnex({ hasTable: true });
    await migration.up(knex);
    expect(knex.schema.createTable).not.toHaveBeenCalled();
  });

  test('down() always refuses and touches nothing: the ledger is permanent', async () => {
    const { knex } = fakeKnex({ hasTable: true });
    await expect(migration.down(knex)).rejects.toThrow(/permanent: roll forward, not back/);
    expect(knex.schema.dropTableIfExists).not.toHaveBeenCalled();
  });
});

describe('voice_gpt_live_ledger mode migration (20261129040000)', () => {
  test('up() adds mode column (VARCHAR(16) NOT NULL DEFAULT sandbox) and (mode, created_at) index', async () => {
    const { knex, columns, indexes } = fakeKnex({ hasTable: true, hasColumn: false });
    await modeMigration.up(knex);
    expect(knex.schema.alterTable).toHaveBeenCalledWith('voice_gpt_live_ledger', expect.any(Function));
    expect(columns).toHaveLength(1);
    expect(columns[0].name).toBe('mode');
    expect(columns[0].kind).toBe('string');
    expect(columns[0].typeArgs).toEqual([16]);
    expect(columns[0].mods).toContainEqual(['notNullable']);
    expect(columns[0].mods).toContainEqual(['defaultTo', 'sandbox']);
    expect(indexes).toEqual([[['mode', 'created_at'], 'voice_gpt_live_ledger_mode_created_idx']]);
  });

  test('up() is idempotent when mode already exists or table is missing', async () => {
    const existing = fakeKnex({ hasTable: true, hasColumn: true });
    await modeMigration.up(existing.knex);
    expect(existing.knex.schema.alterTable).not.toHaveBeenCalled();

    const missing = fakeKnex({ hasTable: false, hasColumn: false });
    await modeMigration.up(missing.knex);
    expect(missing.knex.schema.alterTable).not.toHaveBeenCalled();
  });

  test('down() always refuses and touches nothing: the ledger is permanent', async () => {
    const { knex } = fakeKnex({ hasTable: true, hasColumn: true });
    await expect(modeMigration.down(knex)).rejects.toThrow(/permanent.*roll forward, not back/);
    expect(knex.schema.alterTable).not.toHaveBeenCalled();
  });
});
