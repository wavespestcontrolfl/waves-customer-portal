'use strict';

/**
 * Associations list (admin, read only; Bids > Associations). Communities: every association on file, the most homes
 * first. Managers: mailing addresses that two or more associations share, which are nearly always management
 * companies, the most associations first. association-sync.js fills the table each week. Sends nothing, calls no AI.
 */

const db = require('../../models/db');

const VIEWS = ['managers', 'communities'];
const PAGE_SIZE = 50;
const COLUMNS = ['id', 'kind', 'name', 'county', 'city', 'homes', 'care_of', 'mail_address', 'mail_key'];
const SYNC_JOB = 'association-prospect-sync';

const toRow = (row) => ({
  id: row.id, kind: row.kind, name: row.name, county: row.county, city: row.city, homes: row.homes, careOf: row.care_of, mailAddress: row.mail_address,
});

// Every word typed must be in the name, the town, the manager or the mailing address.
const WORDS_IN = "concat_ws(' ', name, city, county, care_of, mail_address) ILIKE ?";
const matching = (query, q) => String(q || '').trim().split(/\s+/).filter(Boolean)
  .reduce((sofar, word) => sofar.whereRaw(WORDS_IN, [`%${word.replace(/[\\%_]/g, '\\$&')}%`]), query);

async function listCommunities(conn, q, offset) {
  const rows = await matching(conn('association_prospects'), q)
    .orderByRaw('homes DESC NULLS LAST, name, id').limit(PAGE_SIZE).offset(offset)
    .select(...COLUMNS, conn.raw('count(*) OVER () AS total'));
  return { total: Number(rows[0]?.total || 0), rows: rows.map(toRow) };
}

// The name is the care-of line most of them carry; the address stands in when none does.
async function listManagers(conn, q, offset) {
  const found = matching(conn('association_prospects'), q).whereNotNull('mail_key').select('mail_key');
  const rows = await conn('association_prospects').whereIn('mail_key', found)
    .groupBy('mail_key').havingRaw('count(*) > 1')
    .orderByRaw('count(*) DESC, sum(homes) DESC NULLS LAST, mail_key').limit(PAGE_SIZE).offset(offset)
    .select('mail_key', conn.raw(`count(*)::int AS associations, sum(homes)::int AS homes,
      mode() WITHIN GROUP (ORDER BY care_of) AS name, mode() WITHIN GROUP (ORDER BY mail_address) AS address,
      count(*) OVER () AS total`));
  return {
    total: Number(rows[0]?.total || 0),
    rows: rows.map((row) => ({ key: row.mail_key, name: row.name || row.address, address: row.address, associations: row.associations, homes: row.homes })),
  };
}

/** @returns {Promise<{ view: string, pageSize: number, readAt: string|null, total: number, rows: object[] }>} */
async function listAssociations({ view = VIEWS[0], q = '', page = 1 } = {}) {
  const list = await (view === 'managers' ? listManagers : listCommunities)(db, q, (page - 1) * PAGE_SIZE);
  const health = await db('job_health').where({ job_name: SYNC_JOB }).first('last_success_at');
  return { view, pageSize: PAGE_SIZE, readAt: health?.last_success_at ? new Date(health.last_success_at).toISOString() : null, ...list };
}

async function managerAssociations(key) {
  const rows = await db('association_prospects').where({ mail_key: key }).orderByRaw('homes DESC NULLS LAST, name, id').select(...COLUMNS);
  return rows.map(toRow);
}

// Whether the weekly read has never run, good or bad.
const neverRead = async () => !(await db('job_health').where({ job_name: SYNC_JOB }).first('job_name'));

module.exports = { VIEWS, neverRead, listAssociations, managerAssociations };
