'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ownSelection } = require('../local-database');

function selectionFile(t, url) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'waves-local-database-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'database.env');
  if (url) fs.writeFileSync(file, `WAVES_DATABASE_ENVIRONMENT=test\nDATABASE_URL=${url}\n`);
  return file;
}

test('setup and stop refuse a database they did not make, without printing its password', (t) => {
  for (const url of ['postgresql://waves:secret@127.0.0.1:5432/x', 'postgresql://waves_verify:secret@db.example.invalid/x', 'secret-not-a-url']) {
    assert.throws(() => ownSelection(selectionFile(t, url)), (error) => /nothing was changed/.test(error.message) && !error.message.includes('secret'));
  }
});

test('a throwaway database made here is recognized, and no selection is not an error', (t) => {
  assert.equal(ownSelection(selectionFile(t, 'postgresql://waves_verify:pw@127.0.0.1:45000/x')).port, '45000');
  assert.equal(ownSelection(selectionFile(t)), null);
});
