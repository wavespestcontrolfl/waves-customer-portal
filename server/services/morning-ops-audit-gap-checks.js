'use strict';

/**
 * Three old problems no email showed (owner 2026-12-21, "one list"): AutoPay never tried a bill, a caller agreed to a
 * visit that is not booked, and merged code that is not live. Read-only, $0, no AI. The code check makes two GitHub
 * reads with the token the portal already has. A source that cannot be read throws didNotReport(), never "OK".
 */
const { etDateString } = require('../utils/datetime-et');
const { autopayActivePredicate } = require('./autopay-eligibility');
const { billByInvoiceInvoice } = require('./bill-by-invoice');
const { invoicePayerOwnership } = require('./invoice-payer-ownership');
const { OPEN_SELF_PAY_SQL } = require('./open-balance');
const { isInvoiceCardChargeSkippedAtCloseout } = require('./closeout-card-skip');
const { githubGet, repoPath } = require('./intelligence-bar/github-ops-tools');
const { num, usd, plural, groupOf, didNotReport } = require('./morning-ops-audit-list-checks');

const HOUR_MS = 3600 * 1000;
const BOOKING_WAIT_HOURS = 24;
// A normal deploy takes minutes, and none runs from 3:50 to 4:20 AM.
const DEPLOY_WAIT_HOURS = 3;
// The files Railway watches: a change to anything else is not deployed, so it is not waiting.
const DEPLOYED_FILE = /^((server|client|shared|packages|assets|video|scripts|docs\/seo)\/|docs\/gate-index\.md$|package(-lock)?\.json$|\.nvmrc$|deploy\/portal\.Dockerfile$)/;
const GITHUB_MAX_FILES = 300;

// Late bills AutoPay should have charged and nothing ever tried. Left out, because AutoPay is not meant to charge them:
// a bill someone else pays or may pay, a yearly prepay, a visit still ahead, a bill older than the saved card or bank account, a customer billed by invoice,
// and a visit closed with "do not charge the saved card".
async function loadNeverTriedBills(conn, nowDate) {
  const today = etDateString(nowDate);
  const active = autopayActivePredicate(nowDate);
  const res = await conn.raw(`
    SELECT invoices.*,
           GREATEST(invoices.total - COALESCE(invoices.credit_applied, 0) - COALESCE(invoices.amount_paid, 0), 0)::numeric AS open_total
    FROM invoices
    JOIN customers c ON c.id = invoices.customer_id
    WHERE invoices.archived_at IS NULL
      AND ${OPEN_SELF_PAY_SQL}
      AND GREATEST(invoices.total - COALESCE(invoices.credit_applied, 0) - COALESCE(invoices.amount_paid, 0), 0) > 0
      AND invoices.due_date < ?::date - INTERVAL '7 days'
      AND invoices.annual_prepay_term_id IS NULL
      AND COALESCE(invoices.service_date, invoices.due_date) < ?::date
      AND EXISTS (
        SELECT 1 FROM payment_methods saved
        WHERE saved.customer_id = c.id AND saved.autopay_enabled = true AND saved.created_at <= invoices.created_at
      )
      AND NOT EXISTS (SELECT 1 FROM stripe_invoice_charge_attempts a WHERE a.invoice_id = invoices.id)
      AND NOT EXISTS (
        SELECT 1 FROM payments p
        WHERE p.customer_id = c.id AND invoices.id::text IN (p.metadata->>'invoice_id', p.metadata->>'waves_invoice_id')
      )
      AND ${active.sql}
  `, [today, today, active.binding]);
  const bills = [];
  for (const row of res?.rows || []) {
    const exempt = (await invoicePayerOwnership(row, conn)) !== null
      || await billByInvoiceInvoice(conn, row)
      || (await isInvoiceCardChargeSkippedAtCloseout(conn, row, { failClosed: true })).skipped;
    if (!exempt) bills.push(row);
  }
  return bills;
}

async function checkAutopayNeverTried(conn, nowDate) {
  const rows = await loadNeverTriedBills(conn, nowDate);
  if (!rows.length) return { items: [] };
  const total = rows.reduce((sum, r) => sum + num(r.open_total), 0);
  return {
    items: [{
      ...groupOf('autopay-never-tried', rows.map((r) => r.id)),
      bucket: 'office',
      title: `AutoPay is on but never tried ${plural(rows.length, 'late bill')} (${usd(total)})`,
      detail: 'Over 7 days late, with a working card or bank account saved',
      dollarImpact: total,
      urgent48h: false,
      link: '/admin/invoices',
    }],
  };
}

// call-booking-miss-watchdog.js rings these alerts and closes each one when the visit is booked or ruled out. Its
// "-date" alerts are left out: that visit is booked, only on another day.
async function checkAgreedNotBooked(conn, nowDate) {
  const rows = await conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' LIKE 'call-booking-miss%' AND metadata->>'dedupeKey' NOT LIKE 'call-booking-miss-date:%'")
    .where('created_at', '<', new Date(nowDate.getTime() - BOOKING_WAIT_HOURS * HOUR_MS))
    .select(conn.raw("COALESCE(metadata->>'call_log_id', id::text) AS call_id"));
  const calls = [...new Set(rows.map((r) => r.call_id))];
  if (!calls.length) return { items: [] };
  return {
    items: [{
      ...groupOf('agreed-not-booked', calls),
      bucket: 'office',
      title: `${plural(calls.length, 'caller')} agreed to a visit that is not booked`,
      detail: `Waiting over ${BOOKING_WAIT_HOURS} hours. Open the Schedule alert, then book it or close it`,
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/dashboard?bell=open',
    }],
  };
}

async function readWaitingCode(running, before, get) {
  const [newest] = await get(`/repos/${repoPath()}/commits`, { sha: 'main', until: before.toISOString(), per_page: 1 });
  if (!newest?.sha) throw didNotReport();
  const diff = await get(`/repos/${repoPath()}/compare/${running}...${newest.sha}`);
  if (!Number.isInteger(diff?.ahead_by) || !Array.isArray(diff.files)) throw didNotReport();
  return { sha: newest.sha, count: diff.ahead_by, files: diff.files.map((f) => f.filename) };
}

async function checkCodeNotLive(nowDate, { running = process.env.RAILWAY_GIT_COMMIT_SHA, get = githubGet } = {}) {
  if (!running) throw didNotReport();
  const before = new Date(nowDate.getTime() - DEPLOY_WAIT_HOURS * HOUR_MS);
  const waiting = await readWaitingCode(running, before, get).catch(() => { throw didNotReport(); });
  const deploys = waiting.files.length >= GITHUB_MAX_FILES || waiting.files.some((f) => DEPLOYED_FILE.test(f));
  if (!waiting.count || !deploys) return { items: [] };
  return {
    items: [{
      key: `code-not-live:${waiting.sha.slice(0, 10)}`,
      bucket: 'adam',
      title: `${plural(waiting.count, 'finished code change is', 'finished code changes are')} not live`,
      detail: `Merged over ${DEPLOY_WAIT_HOURS} hours ago. Tell Claude: the last deploy did not go through`,
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/dashboard',
    }],
  };
}

module.exports = { DEPLOYED_FILE, loadNeverTriedBills, checkAutopayNeverTried, checkAgreedNotBooked, checkCodeNotLive };
