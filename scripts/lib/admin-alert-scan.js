'use strict';
/**
 * Shared pure matcher for the raw `notifyAdmin(` call-site ratchet, used by
 * both server/tests/admin-alert-raw-callsite-ratchet.test.js and the plain-Node
 * pre-push check (scripts/check-static-ratchets.js).
 */
const ADMIN_ALERT_SKIP_DIRS = new Set(['node_modules', 'tests', '__tests__', 'migrations', 'coverage', 'dist']);
const ADMIN_ALERT_EXCLUDED = new Set(['services/notification-service.js', 'services/admin-alert-compose.js']);
const ADMIN_ALERT_RAW_CALL = /\bnotifyAdmin\s*\(/g;

const countRawNotifyCalls = (source) => source.split('\n')
  .filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line))
  .reduce((n, line) => n + (line.match(ADMIN_ALERT_RAW_CALL) || []).length, 0);

module.exports = {
  ADMIN_ALERT_SKIP_DIRS,
  ADMIN_ALERT_EXCLUDED,
  countRawNotifyCalls,
};
