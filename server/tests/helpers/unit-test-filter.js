/**
 * Jest `--filter` for the `server-unit` shards (no database): leaves out the suites that would only skip themselves.
 * They are about 1 in 7 files, and each still loaded the code it tests before it skipped. They run in the CI steps that
 * have a database; tests/ci-db-suites-reached.test.js fails for one that reaches none. A file that cannot be read or
 * parsed here runs as before.
 *
 * With UNIT_TESTS=client (a PR that changes only client/src, scripts/ci-scope-check.js) it keeps just the suites that can
 * read screen code: those that name the client folder, a script (some scan the whole repo), or a helper that does.
 * Checked on 2026-12-24 by recording every file each suite opened: no other suite read client/src, and no server code
 * outside tests does. Main always runs them all.
 */
const fs = require('fs');
const path = require('path');
const { DB_VAR, onlySkips } = require('./db-skip-gates');

const NAMES = new RegExp(DB_VAR.source.replace(/\$$/, '\\b'));

function skipsWithoutDatabase(file, env = process.env) {
  try {
    const source = fs.readFileSync(file, 'utf8');
    return source.includes('.skip') && NAMES.test(source) && onlySkips(source, env);
  } catch {
    return false;
  }
}

const READS_REPO = /client[/'"`]|[/'"`]client\b|scripts[/'"`]|ls-files|repo_?root/i;

let clientHelpers = null;
function namesClientHelper(source) {
  clientHelpers ??= fs.readdirSync(__dirname)
    .filter((name) => name.endsWith('.js') && READS_REPO.test(fs.readFileSync(path.join(__dirname, name), 'utf8')))
    .map((name) => name.slice(0, -3));
  return clientHelpers.some((name) => source.includes(`helpers/${name}`));
}

function canReadScreens(file) {
  try {
    const source = fs.readFileSync(file, 'utf8');
    return READS_REPO.test(source) || namesClientHelper(source);
  } catch {
    return true;
  }
}

module.exports = async (files) => {
  const wanted = process.env.UNIT_TESTS === 'client' ? files.filter(canReadScreens) : files;
  const filtered = wanted.filter((file) => !skipsWithoutDatabase(file));
  console.log(`unit-test-filter: ${filtered.length} of ${files.length} suites run. Left out: ${files.length - wanted.length} that cannot read the `
    + `screen code this PR changes, ${wanted.length - filtered.length} that need a database.`);
  return { filtered };
};
module.exports.skipsWithoutDatabase = skipsWithoutDatabase;
module.exports.canReadScreens = canReadScreens;
