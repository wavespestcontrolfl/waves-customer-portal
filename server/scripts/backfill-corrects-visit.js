/**
 * One-off (owner 2026-12-28, ask 124 "build it"): link each finished re-service to the visit it put right, where exactly
 * one fits (services/corrects-visit.js onlyCandidate). Several or none stay blank for the office.
 *
 *   node server/scripts/backfill-corrects-visit.js --out pairs.json            # dry run: finds the pairs, writes nothing to the database
 *   node server/scripts/backfill-corrects-visit.js --apply pairs.json          # writes those pairs, all or none
 *   node server/scripts/backfill-corrects-visit.js --undo pairs.json           # takes back the ones still as written
 *
 * Writes scheduled_services.corrects_visit_id and corrects_visit_set_by only: no text, status, bill or updated_at. --apply
 * works the pairs out again under lock and stops, with nothing written, when they are not the file's. The file holds ids only.
 */
require('dotenv').config();
const fs = require('fs');
const db = require('../models/db');
const { onlyCandidate } = require('../services/corrects-visit');

const [mode, file] = process.argv.slice(2);

const openReservices = (conn) => conn('scheduled_services')
  .where({ is_callback: true, status: 'completed' }).whereNull('corrects_visit_id').whereNull('corrects_visit_set_by').orderBy('id');

async function findPairs(conn, visits) {
  const pairs = [];
  for (const { id } of visits) {
    const only = await onlyCandidate(conn, id);
    if (only) pairs.push({ id, corrects: only.id });
  }
  return pairs;
}

async function apply(pairs) {
  await db.transaction(async (trx) => {
    const now = await findPairs(trx, await openReservices(trx).forUpdate().select('id'));
    if (JSON.stringify(now) !== JSON.stringify(pairs)) throw new Error(`the pairs changed since the dry run (${pairs.length} then, ${now.length} now): run it again`);
    for (const { id, corrects } of pairs) {
      await trx('scheduled_services').where({ id }).update({ corrects_visit_id: corrects, corrects_visit_set_by: 'automatic' });
    }
  });
  console.log(`linked ${pairs.length}`);
}

async function undo(pairs) {
  let undone = 0;
  for (const { id, corrects } of pairs) {
    undone += await db('scheduled_services').where({ id, corrects_visit_id: corrects, corrects_visit_set_by: 'automatic' })
      .update({ corrects_visit_id: null, corrects_visit_set_by: null });
  }
  console.log(`taken back ${undone} of ${pairs.length}`);
}

async function main() {
  if (!file || !['--out', '--apply', '--undo'].includes(mode)) throw new Error('use --out <file>, --apply <file> or --undo <file>');
  if (mode !== '--out') {
    const pairs = JSON.parse(fs.readFileSync(file, 'utf8'));
    return mode === '--apply' ? apply(pairs) : undo(pairs);
  }
  const visits = await openReservices(db).select('id');
  const pairs = await findPairs(db, visits);
  fs.writeFileSync(file, JSON.stringify(pairs), { flag: 'wx' });
  return console.log(`${visits.length} finished re-services with no link: ${pairs.length} have exactly one visit that fits, ${visits.length - pairs.length} stay blank`);
}

main().then(() => db.destroy()).catch(async (err) => { console.error(err.message); await db.destroy(); process.exit(1); });
