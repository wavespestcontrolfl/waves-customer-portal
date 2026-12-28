// Postgres compiled our larger reads on every call, seconds at a time, until knexfile.js turned JIT off for each
// connection. A connection that does not say so brings the slow screens back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('knexfile connections', () => {
  const before = process.env.PGOPTIONS;
  afterEach(() => { if (before === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = before; });

  test.each(['development', 'production'])('%s opens with JIT off, and stays read-only for a report that asks for it', async (env) => {
    process.env.PGOPTIONS = '-c default_transaction_read_only=on';
    jest.resetModules();
    const knexConfig = require('../knexfile');
    const { connection } = knexConfig[env];
    const local = { ...connection, ssl: false }; // the test database has no certificate
    const db = require('knex')({ ...knexConfig[env], connection: local, pool: { min: 0, max: 1 } });
    try {
      expect((await db.raw('SHOW jit')).rows[0].jit).toBe('off');
      expect((await db.raw('SHOW default_transaction_read_only')).rows[0].default_transaction_read_only).toBe('on');
    } finally {
      await db.destroy();
    }
  });
});
