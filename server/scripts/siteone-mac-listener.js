/**
 * siteone-mac-listener.js — prices and buys a cart order minutes after the tap, from the owner's Mac.
 *
 * Runs all day beside the morning job. When someone taps Order or Buy (tech-cart.js notifies ORDER_CHANNEL in the tap's own
 * transaction), it starts the Mac's order command, the same one the morning job runs, as a NEW process: that process reads
 * the live gates and caps itself, so nothing here can hold an old setting. This script never orders, claims or changes a
 * request, and it never opens Chrome.
 *
 * A missed notification is not lost: every minute it looks for cart lines still waiting. A line that is still waiting after
 * a run (Chrome closed, signed out, another order in the way) is tried again after 1, 5, 15, then 60 minutes. A test run or
 * a stopped order is back in the cart, so it is not waiting and never starts another run.
 *
 * The same run reads our orders on the SiteOne account when it is time to (siteone-account-orders.js says when), so it starts for that too.
 *
 * Each minute it also stamps job_health (`siteone-mac-listener`), which the office's cart reads to say the Mac is not
 * running. Any database trouble ends the process, and the Mac's LaunchAgent (KeepAlive) starts it again.
 *
 * Usage (same environment as the morning job, DATABASE_URL = the public URL; everything after -- is the order command):
 *   node scripts/siteone-mac-listener.js -- /path/to/the/morning/wrapper
 */
const { spawn } = require('child_process');

const TICK_MS = 60 * 1000;
const RETRY_MINUTES = [1, 5, 15, 60];

/**
 * `waiting()` → ids of cart lines nobody has claimed; `runOnce()` → true when the order command succeeded. One run at a
 * time: a tap during a run is looked at again as soon as it ends.
 */
function createListener({ waiting, runOnce, now = () => Date.now() }) {
  let tried = new Set();
  let failures = 0;
  let retryAt = 0;
  let lastRunOk = true;
  let running = null;
  let again = false;

  // A new tap goes at once, unless the last run could not order at all: then it waits its turn like the rest.
  const isDue = (ids) => ids.length > 0 && (now() >= retryAt || (lastRunOk && ids.some((id) => !tried.has(id))));

  async function look() {
    do {
      again = false;
      const ids = await waiting();
      if (!ids.length) { tried = new Set(); failures = 0; retryAt = 0; }
      if (!isDue(ids)) continue;
      lastRunOk = await runOnce();
      const left = await waiting();
      tried = new Set(ids.filter((id) => left.includes(id)));
      if (tried.size || !lastRunOk) {
        retryAt = now() + RETRY_MINUTES[Math.min(failures, RETRY_MINUTES.length - 1)] * 60 * 1000;
        failures += 1;
      } else { failures = 0; retryAt = 0; }
    } while (again);
  }

  return {
    check() {
      if (running) { again = true; return running; }
      running = look().finally(() => { running = null; });
      return running;
    },
    ok: () => lastRunOk,
  };
}

function commandFrom(argv) {
  const at = argv.indexOf('--');
  const command = at < 0 ? [] : argv.slice(at + 1);
  if (!command.length) throw new Error('siteone-mac-listener: give the order command after --');
  return command;
}

function runCommand([file, ...args]) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: 'inherit' });
    child.on('error', (err) => { console.error(`siteone-mac-listener: the order command did not start: ${err.message}`); resolve(false); });
    child.on('exit', (code) => resolve(code === 0));
  });
}

async function main(argv = process.argv.slice(2)) {
  const command = commandFrom(argv);
  const db = require('../models/db');
  const { recordLeaseFreeJobEnd } = require('../utils/cron-lock');
  const { ORDER_CHANNEL, LISTENER_JOB, waitingCartOrders } = require('../services/procurement/tech-cart');
  const { waitingQuotes } = require('../services/procurement/cart-quote');
  const { answeredTaps } = require('../services/procurement/tech-auto-buy');
  const { answeredQuickOrders } = require('../services/procurement/quick-order');
  const { orderReadDue } = require('../services/procurement/siteone-account-orders');
  // Never stops the listener: orders do not depend on it.
  const toRead = () => orderReadDue({ conn: db }).then((why) => (why ? [`read:${why}`] : []), (err) => { console.error(`siteone-mac-listener: orders to read not known: ${err.message}`); return []; });
  const waiting = async () => [...await toRead(), ...await waitingCartOrders(db), ...(await waitingQuotes(db)).map(({ quote }) => quote.id), ...(await answeredTaps(db)).map(({ rows }) => `answered:${rows[0].id}`), ...(await answeredQuickOrders(db)).map(({ row }) => `answered:${row.id}`)];
  const stop = (err) => { console.error(`siteone-mac-listener stopped: ${err.message}`); process.exit(1); };
  const listener = createListener({ waiting, runOnce: () => runCommand(command) });
  const check = () => listener.check().catch(stop);
  const conn = await db.client.acquireRawConnection();
  conn.on('error', stop);
  conn.on('end', () => stop(new Error('the database connection closed')));
  conn.on('notification', check);
  await conn.query(`LISTEN ${ORDER_CHANNEL}`);
  const tick = async () => {
    // A connection that died quietly never answers, so no answer in a minute ends the process too.
    const dead = setTimeout(() => stop(new Error('the database did not answer')), TICK_MS);
    await conn.query('SELECT 1');
    clearTimeout(dead);
    await recordLeaseFreeJobEnd(LISTENER_JOB, Date.now(), listener.ok() ? null : new Error('the last order run failed'));
    check();
  };
  await tick();
  setInterval(() => tick().catch(stop), TICK_MS);
  console.log('siteone-mac-listener: waiting for orders');
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exit(1); });

module.exports = { createListener, commandFrom };
