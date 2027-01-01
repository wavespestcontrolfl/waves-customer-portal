'use strict';
// The day feed reads every visit's completion profile in two lookups (docs/speed-rules.md rule 3). Each answer must be the one
// resolveCompletionProfileForScheduledService gives for that visit by itself.
jest.mock('../models/db', () => jest.fn());
const { completionProfileReader, resolveCompletionProfileForScheduledService } = require('../services/service-completion-profiles');

const SERVICES = [
  { id: 's1', service_key: 'pest_general_quarterly', name: 'Quarterly Pest Control Service', category: 'pest', billing_type: 'recurring' },
  { id: 's2', service_key: 'flea_tick', name: 'Flea Control Service', category: 'pest', billing_type: 'one_time' },
];
const PROFILES = [{ service_key: 'flea_tick', active: true, completion_mode: 'service_report', project_type: 'flea', service_name: 'Flea Control Service' }];

// Answers the lookups both ways of asking make, and counts them.
function fakeDb({ listFails = false } = {}) {
  const asked = [];
  const knex = (table) => {
    const filters = [];
    const rows = () => (table === 'services' ? SERVICES : table === 'service_completion_profiles' ? PROFILES : []).filter((row) => filters.every((keep) => keep(row)));
    const query = {
      keys: null,
      select() { return query; },
      where(match) { filters.push((row) => Object.entries(match).every(([key, value]) => row[key] === value)); return query; },
      whereIn(column, values) {
        query.list = true;
        filters.push((row) => (Array.isArray(values) ? values : values.serviceKeys()).includes(row[column]));
        return query;
      },
      serviceKeys: () => rows().map((row) => row.service_key),
      whereRaw() { filters.push(() => false); return query; },
      first: async () => { asked.push(table); return rows()[0]; },
      then(resolve, reject) {
        asked.push(table);
        return (listFails && query.list ? Promise.reject(new Error('read failed')) : Promise.resolve(rows())).then(resolve, reject);
      },
    };
    return query;
  };
  knex.schema = { hasTable: async () => true };
  return { knex, asked };
}

const one = (knex) => (row) => resolveCompletionProfileForScheduledService(row, knex);
const visit = (id, serviceId) => ({ id, service_id: serviceId, service_type: 'Visit' });
const VISITS = [visit('v1', 's1'), visit('v2', 's2'), visit('v3', 's2'), visit('v4', 's1')];

test('gives each visit the profile it gets by itself, in two lookups', async () => {
  const { knex, asked } = fakeDb();
  const readProfile = await completionProfileReader(VISITS, one(knex), knex);
  const read = await Promise.all(VISITS.map(readProfile));
  expect(asked).toEqual(['services', 'service_completion_profiles']);
  expect(read).toEqual(await Promise.all(VISITS.map((row) => resolveCompletionProfileForScheduledService(row, knex))));
  expect(read.map((profile) => profile.serviceKey)).toEqual(['pest_general_quarterly', 'flea_tick', 'flea_tick', 'pest_general_quarterly']);
});

test('looks each visit up by itself when the list cannot be read', async () => {
  const { knex } = fakeDb({ listFails: true });
  const readProfile = await completionProfileReader(VISITS, one(knex), knex);
  expect((await readProfile(VISITS[1])).serviceKey).toBe('flea_tick');
});

test('asks nothing for visits with no service, and hands them to the one-by-one rules', async () => {
  const { knex, asked } = fakeDb();
  const readProfile = await completionProfileReader([{ id: 'v9', service_id: null, service_type: '' }], one(knex), knex);
  expect(asked).toEqual([]);
  expect((await readProfile({ id: 'v9', service_id: null, service_type: '' })).synthesized).toBe(true);
});
