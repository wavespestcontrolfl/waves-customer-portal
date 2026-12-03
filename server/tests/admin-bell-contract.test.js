/**
 * Permanent CI bell contract guardrail (owner 2026-12-02).
 *
 * Activity feed is the default surface for admin notifications. Any code path
 * that rings the shared owner phone bell (`bell: true` or `raiseAdminAlert`)
 * must declare a close/expiry/supersede or dedupe contract so new alert types
 * cannot pile up as permanent zombie bells.
 *
 * Legacy allowlists below may ONLY shrink over time; adding a new uncontracted
 * phone-bell site fails CI immediately.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SERVER_ROOT = path.resolve(__dirname, '..');

function walkJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out.sort();
}

const SOURCE_FILES = [
  ...walkJsFiles(path.join(SERVER_ROOT, 'services')),
  ...walkJsFiles(path.join(SERVER_ROOT, 'routes')),
];

const rel = (abs) => path.relative(SERVER_ROOT, abs).replace(/\\/g, '/');

// Helper/infrastructure modules that define or comment on raiseAdminAlert rather than emitting an alert.
const RAISE_ADMIN_ALERT_INFRA_FILES = new Set([
  'services/admin-alert-compose.js',
  'services/admin-alert-injected.js',
  'services/admin-alert-routing.js',
]);

// Existing raiseAdminAlert callers without an explicit dedupeKey (pre-existing one-off or FYI digest emitters).
// This list may ONLY shrink; any new raiseAdminAlert caller must declare both doneWhen and dedupeKey.
const LEGACY_UNKEYED_RAISE_ALERT_FILES = new Set([
  'routes/requests.js',
  'services/customer-dedupe.js',
  'services/inventory-unit-review.js',
  'services/no-show-fee-step.js',
]);

// Existing direct `bell: true` sites without an inline dedupe/close/activity contract.
// This list may ONLY shrink; never add a new file here — add a dedupeKey + close rule instead.
const LEGACY_UNKEYED_BELL_FILES = new Set([
  'services/bell-banners.js',
  'services/collections/outbound-voice/flags.js',
  'services/estimate-change-request.js',
  'services/estimate-measurement-review.js',
  'services/intelligence-bar/tools.js',
  'services/messaging/sync-optout.js',
  'services/slot-reservation.js',
  'services/voice-agent/relay-reservice.js',
]);

// Recognized lifecycle/dedupe contract markers for `bell: true` files.
const BELL_CONTRACT_RE = /\b(dedupeKey|opsKey|ops-digest|alertEpisodes|raiseAdminAlert|closeAdminAlert|admin-alert-relevance|schedule_conflict)\b|feed\s*:\s*['"]activity['"]/;

describe('admin phone bell CI contract', () => {
  test('every raiseAdminAlert caller declares doneWhen and a dedupeKey contract (legacy allowlist may only shrink)', () => {
    const missingDoneWhen = [];
    const unkeyed = [];
    for (const file of SOURCE_FILES) {
      const name = rel(file);
      if (RAISE_ADMIN_ALERT_INFRA_FILES.has(name)) continue;
      const src = fs.readFileSync(file, 'utf8');
      if (!/\braiseAdminAlert\s*\(/.test(src)) continue;
      const hasDoneWhen = /\bdoneWhen\b/.test(src);
      const hasDedupe = /\bdedupeKey\b|\braiseAdminAlertWithReopen\b/.test(src);
      if (!hasDoneWhen) missingDoneWhen.push(name);
      if (!hasDedupe) unkeyed.push(name);
    }
    expect(missingDoneWhen).toEqual([]);
    const unexpectedUnkeyed = unkeyed.filter((f) => !LEGACY_UNKEYED_RAISE_ALERT_FILES.has(f));
    expect(unexpectedUnkeyed).toEqual([]);

    const unkeyedSet = new Set(unkeyed);
    const staleAllowlist = [...LEGACY_UNKEYED_RAISE_ALERT_FILES].filter((f) => !unkeyedSet.has(f));
    expect(staleAllowlist).toEqual([]);
  });

  test('every new bell: true file declares a dedupe/close/activity contract (legacy allowlist may only shrink)', () => {
    const uncontracted = [];
    for (const file of SOURCE_FILES) {
      const name = rel(file);
      const src = fs.readFileSync(file, 'utf8');
      if (!/\bbell\s*:\s*true\b/.test(src)) continue;
      if (!BELL_CONTRACT_RE.test(src)) uncontracted.push(name);
    }

    const unexpected = uncontracted.filter((f) => !LEGACY_UNKEYED_BELL_FILES.has(f));
    expect(unexpected).toEqual([]);

    // Keep the allowlist honest: once a legacy file gains a contract or stops ringing, remove it here.
    const uncontractedSet = new Set(uncontracted);
    const staleAllowlist = [...LEGACY_UNKEYED_BELL_FILES].filter((f) => !uncontractedSet.has(f));
    expect(staleAllowlist).toEqual([]);
  });
});
