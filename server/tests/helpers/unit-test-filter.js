/**
 * Jest `--filter` for the `server-unit` shards (no database): leaves out the suites that would only skip themselves.
 * They are about 1 in 7 files, and each still loaded the code it tests before it skipped. They run in the CI steps that
 * have a database; tests/ci-db-suites-reached.test.js fails for one that reaches none. A file that cannot be read or
 * parsed here runs as before.
 */
const fs = require('fs');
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

module.exports = async (files) => {
  const filtered = files.filter((file) => !skipsWithoutDatabase(file));
  console.log(`unit-test-filter: ${files.length - filtered.length} of ${files.length} suites need a database and were left out`);
  return { filtered };
};
module.exports.skipsWithoutDatabase = skipsWithoutDatabase;
