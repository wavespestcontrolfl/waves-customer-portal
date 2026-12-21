'use strict';

// Read one reviewed office record from stdin. A preview always rolls back.
const { readFileSync } = require('node:fs');
const db = require('../models/db');
const { verifyCommissionPlan } = require('../services/verified-commission-plan');

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--apply')) throw new Error('Use --apply or no options');
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const trx = await db.transaction();
  try {
    const result = await verifyCommissionPlan(trx, input);
    if (args.length) await trx.commit();
    else await trx.rollback();
    console.log(JSON.stringify({ dryRun: !args.length, ...result }));
  } finally {
    if (!trx.isCompleted()) await trx.rollback();
  }
}

main().catch((err) => {
  console.error(err.code ? 'Verification failed. Check record and database constraints.' : err.message);
  process.exitCode = 1;
}).finally(() => db.destroy());
