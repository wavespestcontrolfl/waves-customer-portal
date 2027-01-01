jest.mock('../models/db', () => require('knex')({ client: 'pg' }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => next(),
  requireTechOrAdmin: (req, res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));

const db = require('../models/db');
const router = require('../routes/admin-triage');
const list = router.stack.find((layer) => layer.route?.path === '/' && layer.route.methods.get).route.stack[0].handle;
const customerId = '11111111-1111-4111-8111-111111111111';

async function listQuery(query) {
  const statements = [];
  const runner = jest.spyOn(db.client, 'runner').mockImplementation((builder) => ({
    run: async () => {
      statements.push(builder.toSQL());
      return [];
    },
  }));
  const response = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  try {
    await list({ query, techRole: 'admin' }, response);
    expect(response.status).not.toHaveBeenCalled();
    // Only the booking / estimate address question carries an answer about the selected address.
    const answer = query.address_confirmation === 'true' ? { address_notice: null } : {};
    expect(response.json).toHaveBeenCalledWith({ items: [], ...answer });
    return statements[0];
  } finally {
    runner.mockRestore();
  }
}

test('address-only lookup filters in SQL before the default inbox limit', async () => {
  const { sql, bindings } = await listQuery({ status: 'active', customer_id: customerId, address_confirmation: 'true' });
  expect(sql).toContain('"triage_items"."reason_code" in (');
  expect(sql.indexOf('"triage_items"."reason_code" in (')).toBeLessThan(sql.indexOf(' limit '));
  // customerId twice: the customer scope, then the relink guard's
  // dispute_customer_id predicate (codex #4666 r33 P2).
  expect(bindings).toEqual([
    'open', 'in_progress', customerId, customerId,
    'missing_unit_number', 'address_unverified', 'missing_service_address',
    'low_confidence_address', 'address_validation_unavailable', 'address_unverifiable',
    'address_not_validated', 'on_file_proof_customer_mismatch', 'address_recovered', 'address_readback', 'on_file_house_number_conflict', 100,
  ]);
});

test.each([undefined, 'false'])('ordinary triage listing keeps all reasons when filter is %s', async (flag) => {
  const { sql, bindings } = await listQuery({ status: 'active', customer_id: customerId, address_confirmation: flag });
  expect(sql).not.toContain('"triage_items"."reason_code" in (');
  expect(bindings).toEqual(['open', 'in_progress', customerId, customerId, 100]);
});

test('one call\'s cards, or the cards no call holds, are picked in SQL', async () => {
  const call = '22222222-2222-4222-8222-222222222222';
  const one = await listQuery({ status: 'active', call_log_id: call });
  expect(one.sql).toContain('"triage_items"."call_log_id" = ?');
  expect(one.bindings).toContain(call);
  expect((await listQuery({ status: 'active', no_call: '1' })).sql).toContain('"triage_items"."call_log_id" is null');
});

test.each(['customer_id', 'call_log_id'])('a malformed %s is refused, never read as every card', async (key) => {
  const response = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  await list({ query: { [key]: 'nope' }, techRole: 'admin' }, response);
  expect(response.status).toHaveBeenCalledWith(400);
});
