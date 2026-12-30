// A tool that catches its own database error answers { error } instead of throwing. The build's smoke check must still fail it:
// get_lost_analysis read a column that never existed for eight months while the check passed.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('execute-smoke and a tool that hides a bad query', () => {
  const db = require('../models/db');
  const { run } = require('../contract-tests/validators/execute-smoke');
  const smoke = (execute) => run({ name: 'sample', surface: 'test', schema: { type: 'object', properties: {} }, execute });
  const badQuery = () => db('leads').select('no_such_column').limit(1);
  afterAll(() => db.destroy());

  test('an error answer after a query on a missing column fails', async () => {
    const result = await smoke(async () => { try { return await badQuery(); } catch { return { error: 'Tool failed' }; } });
    expect(result).toMatchObject({ pass: false, severity: 'critical' });
    expect(result.errors[0]).toContain('no_such_column');
  });

  test('a tool that does without an optional column, or says a record was not found, passes', async () => {
    expect((await smoke(async () => { try { return await badQuery(); } catch { return { rows: [] }; } })).pass).toBe(true);
    expect((await smoke(async () => ({ error: 'Customer not found' }))).pass).toBe(true);
  });
});
