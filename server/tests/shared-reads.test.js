'use strict';
const knex = require('knex')({ client: 'pg' });
const { sharedReads } = require('../utils/shared-reads');

// knex builds the real SQL; only the trip to the database is replaced.
function countingConn(answer) {
  const asked = [];
  const conn = new Proxy(knex, {
    apply(target, self, args) {
      const query = target(...args);
      query.then = (resolve, reject) => {
        asked.push(query.toString());
        return Promise.resolve().then(() => answer(query.toString())).then(resolve, reject);
      };
      return query;
    },
  });
  return { conn, asked };
}

test('the same question is asked once and every asker gets the answer', async () => {
  const { conn, asked } = countingConn((sql) => [{ sql }]);
  const shared = sharedReads(conn);
  const staff = () => shared('technicians').where({ employment_status: 'active' }).select('id');
  const [one, two] = await Promise.all([staff(), staff()]);
  expect(await staff()).toEqual(one);
  expect(two).toEqual(one);
  expect(asked).toHaveLength(1);
});

test('a question that differs only in a value is its own question', async () => {
  const { conn, asked } = countingConn((sql) => sql);
  const shared = sharedReads(conn);
  const out = await Promise.all(['a', 'b'].map((id) => shared('services').where({ id }).first('name')));
  expect(out[0]).toContain("'a'");
  expect(out[1]).toContain("'b'");
  expect(asked).toHaveLength(2);
});

test('a failed read reaches every asker, and the next list asks again', async () => {
  let fail = true;
  const { conn, asked } = countingConn(() => { if (fail) throw new Error('read failed'); return []; });
  const shared = sharedReads(conn);
  await expect(shared('services').select('id')).rejects.toThrow('read failed');
  await expect(shared('services').select('id').catch((err) => err.message)).resolves.toBe('read failed');
  fail = false;
  expect(await sharedReads(conn)('services').select('id')).toEqual([]);
  expect(asked).toHaveLength(2);
});

test('the rest of the connection is the connection', () => {
  expect(sharedReads(knex).raw('1 = ?', [1]).toString()).toBe('1 = 1');
  expect(Boolean(sharedReads(knex).isTransaction)).toBe(Boolean(knex.isTransaction));
});
